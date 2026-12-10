"""Export isolated V9 prompts, measure authored projects, prepare blind pairs and tally reviews."""
import hashlib
from collections import Counter
import io
import json
import math
from pathlib import Path
import secrets
import statistics
import sys

from .cmd_shots import Parser, UsageError, read_json, validate_plan
from .common import EXIT_ERROR, EXIT_TARGET_MISSED, EXIT_USAGE, REPO, log, run, summary
from .look_acceptance import nova

PROMPTS = REPO / "docs/look/benchmark/v9-prompts.json"
VARIANTS = ("detailed", "short")


def cases():
    from .cmd_look import cohort_files
    known = cohort_files()
    return {f"{category}-{variant}": {"category": category, "variant": variant, "prompt": info[variant],
             "cohort": expected if (expected := info.get("cohort", f"v9-{category}-sdr")) in known else None}
            for category, info in read_json(PROMPTS)["categories"].items() for variant in VARIANTS}


def file_sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def text_sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def evidence_file(parent, relative):
    path = (parent / relative).resolve()
    if not path.is_relative_to(parent) or not path.is_file():
        raise UsageError(f"missing evidence file or outside its own tree: {relative}")
    return path


def new_output(request):
    out = request.resolve()
    if out.is_relative_to(REPO) and ".nova" not in out.relative_to(REPO).parts:
        raise UsageError("benchmark evidence must be under .nova or outside the repository")
    out.mkdir(parents=True, exist_ok=False)
    return out


def export_prompts(out):
    authored = cases()
    for task_id, task in authored.items():
        directory = out / task_id
        directory.mkdir()
        (directory / "task.txt").write_text(task["prompt"] + "\n", encoding="utf-8", newline="\n")
    return len(authored)


def capture(task_id, project, out):
    task = cases()[task_id]
    brief = read_json(project / "brief.json")
    if brief.get("request", "").strip() != task["prompt"]:
        raise UsageError("brief.request must be the untouched task text")
    planned = validate_plan(brief)
    if len(planned) != 7:
        raise UsageError("V9 requires exactly two heroes plus the five other standard shots")
    revision_code, revision = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    if revision_code:
        raise RuntimeError("cannot record engine revision")
    brief_rc, _ = nova("brief", project, "--check")
    if brief_rc:
        raise UsageError("project has not passed brief --check")
    rc, shots = nova("shots", project, "--plan", project / "brief.json", "--mode", "hybrid", "--res", "960x540", "--out", out, timeout=3600)
    if rc:
        raise RuntimeError(f"shots failed (exit {rc})")
    manifest = Path(shots["manifest"]).resolve()
    look_path = out / "look.json"
    cohort = ["--cohort", task["cohort"]] if task["cohort"] else []
    rc, _ = nova("look", manifest, "--brief", project / "brief.json", "--out", look_path,
                 "--table", out / "look.md", *cohort, timeout=1800)
    if rc:
        raise RuntimeError(f"look failed (exit {rc})")
    hero = next(shot for shot in planned if shot["role"] == "hero")
    rc, perf = nova("bench", project, "runs=3", "frames=600", "windowed=1", "res=1920x1080",
                    "mode=hybrid", "upscaler=dlss", "quality=quality", f"view={hero['view']}", timeout=3600)
    row = {"version": 1, "id": task_id, "prompt_sha256": text_sha(task["prompt"]), "project": str(project), "engine_revision": revision.strip(),
           "brief_sha256": file_sha(project / "brief.json"), "shots": str(manifest.relative_to(out)), "shots_sha256": file_sha(manifest),
           "beauty_sha256": {shot["id"]: file_sha(evidence_file(manifest.parent, shot["images"]["beauty"])) for shot in read_json(manifest)["shots"]},
           "look": look_path.name, "look_sha256": file_sha(look_path), "performance_exit": rc, "performance": perf}
    write_json(out / "case.json", row)
    return row


def case_objective(task, row, measurement_dir, shot_ids):
    look = evidence_file(measurement_dir, row["look"])
    if file_sha(look) != row["look_sha256"]:
        raise UsageError("measurement report digest mismatch")
    report = read_json(look)
    if report["cohort"] != task["cohort"] or {s["id"] for s in report["shots"]} != shot_ids:
        raise UsageError("case metrics do not cover corresponding shots/cohort")
    if not task["cohort"]:
        return None
    from .cmd_look import cohort_limits
    limits = cohort_limits(task["cohort"])
    hits = 0
    for shot in report["shots"]:
        rows = [measure for measure in shot["self_assessment"] if measure["metric"] in limits]
        if len(rows) != len(limits) or {measure["metric"] for measure in rows} != limits.keys():
            raise UsageError("measurement report lacks the complete calibrated metric set")
        hits += sum(measure["status"] == "within-cohort" and type(measure["value"]) in (int, float)
                    and math.isfinite(measure["value"]) and all(bound is None or check(measure["value"], bound)
                    for bound, check in zip(limits[measure["metric"]], (lambda x, y: x >= y, lambda x, y: x <= y))) for measure in rows)
    return {"within": hits, "total": len(shot_ids) * len(limits)}


def case_performance(row):
    perf = row["performance"]
    cadence = perf.get("frame_ms", {})
    times = [cadence.get(key) for key in ("p50", "p99", "max")]
    vram = perf.get("vram_mb")
    display = perf.get("display", {})
    fps = display.get("render_fps")
    values = [*times, vram, fps]
    valid = (all(type(v) in (int, float) and math.isfinite(v) and v > 0 for v in values) and times == sorted(times)
             and perf.get("runs") == 3 and perf.get("frames") == 600 and bool(perf.get("adapter")) and display.get("upscaler") == "dlss")
    ok = valid and row["performance_exit"] == 0 and fps >= 60 and vram <= 7 * 1024
    return {"ok": bool(ok), "frame_ms": cadence, "vram_mb": vram, "render_fps": fps, "adapter": perf.get("adapter")}


def shot_slots(plan):
    count = 0
    for shot in plan:
        role = shot["role"]
        if role == "hero":
            count += 1
            role = f"hero-{count}"
        yield role, shot


def reference_image(parent, record):
    if not (isinstance(record["source"], str) and record["source"].startswith("https://")
            and isinstance(record["license"], str) and record["license"].strip()):
        raise UsageError("each reference requires a public source and an explicit permission/license")
    image = evidence_file(parent, record["file"])
    if file_sha(image) != record["sha256"]:
        raise UsageError("reference checksum mismatch")
    return image


def load_intake(intake):
    data = read_json(intake)
    authored = cases()
    if data.get("version") != 1 or len(data["cases"]) != len(authored) or {r["id"] for r in data["cases"]} != authored.keys():
        raise UsageError("intake needs all 14 distinct benchmark cases")
    sessions, projects, revisions, measurements, comparisons = set(), set(), set(), {}, []
    for entry in data["cases"]:
        task_id, session = entry["id"], entry["session"]
        if not isinstance(session, str) or not session.strip() or session in sessions or entry.get("fresh_session") is not True:
            raise UsageError("creator sessions must be distinct with fresh-session provenance")
        sessions.add(session)
        path = evidence_file(intake.parent, entry["measurement"])
        row = read_json(path)
        task = authored[task_id]
        digest = text_sha(task["prompt"])
        project = Path(row["project"]).resolve()
        if (row.get("version") != 1 or row["id"] != task_id or digest != row["prompt_sha256"] or digest != entry["prompt_sha256"]
                or project in projects or file_sha(project / "brief.json") != row["brief_sha256"]):
            raise UsageError(f"{task_id}: capture and exact prompt/project provenance do not match")
        projects.add(project)
        revision = row["engine_revision"]
        if len(revision) != 40 or any(ch not in "0123456789abcdef" for ch in revision):
            raise UsageError("missing engine revision")
        revisions.add(revision)
        manifest = evidence_file(path.parent, row["shots"])
        shots = read_json(manifest)
        plan = validate_plan(shots)
        if (file_sha(manifest) != row["shots_sha256"] or Path(shots["project"]).resolve() != project
                or shots.get("size") != [960, 540] or shots.get("mode") != "hybrid" or len(plan) != 7):
            raise UsageError(f"{task_id}: capture protocol mismatch")
        for slot, shot in shot_slots(plan):
            photo = evidence_file(manifest.parent, shot["images"]["beauty"])
            clay = evidence_file(manifest.parent, shot["images"]["clay"])
            ref = reference_image(intake.parent, data["references"][task["category"]][slot])
            if file_sha(photo) != row["beauty_sha256"][shot["id"]] or file_sha(photo) in (file_sha(ref), file_sha(clay)):
                raise UsageError(f"{task_id}/{slot}: invalid or substituted capture")
            comparisons.append((task_id, photo, ref))
        if len(set(row["beauty_sha256"].values())) != 7:
            raise UsageError(f"{task_id}: standard views were duplicated")
        measurements[task_id] = {"objective": case_objective(task, row, path.parent, {s["id"] for s in plan}),
                                 "performance": case_performance(row)}

    if len(revisions) != 1:
        raise UsageError("all candidates must be measured on the same engine revision")
    return sorted(sessions), measurements, comparisons


def rendered_pair_image(src):
    from PIL import Image, ImageCms, ImageOps

    with Image.open(src) as image:
        pixels = ImageOps.exif_transpose(image)
        if "icc_profile" in pixels.info:
            pixels = ImageCms.profileToProfile(pixels, ImageCms.ImageCmsProfile(io.BytesIO(pixels.info["icc_profile"])),
                                               ImageCms.createProfile("sRGB"), outputMode="RGB")
        else:
            pixels = pixels.convert("RGB")
        pixels.thumbnail((960, 540), Image.Resampling.LANCZOS)
        clean = Image.new("RGB", (960, 540), (29, 29, 29))
        clean.paste(pixels, ((960 - pixels.width) // 2, (540 - pixels.height) // 2))
        stream = io.BytesIO()
        clean.save(stream, format="PNG")
        return stream.getvalue()


def packet_id(files):
    return text_sha(json.dumps(files, sort_keys=True, separators=(",", ":")))


def prepare(intake, out):
    sessions, measurements, comparisons = load_intake(intake)
    randomized = secrets.SystemRandom()
    randomized.shuffle(comparisons)
    blind = out / "blind"
    blind.mkdir()
    index = {}
    for task, photo, ref in comparisons:
        key = secrets.token_hex(10)
        sides = [photo, ref]
        randomized.shuffle(sides)
        pair = blind / key
        pair.mkdir()
        index[key] = {"case": task, "candidate": "AB"[sides.index(photo)]}
        for side, src in zip("AB", sides):
            (pair / f"{side}.png").write_bytes(rendered_pair_image(src))
    files = {key: [file_sha(blind / key / f"{side}.png") for side in "AB"] for key in sorted(index)}
    packet = packet_id(files)
    write_json(blind / "pairs.json", {"version": 1, "packet": packet, "pairs": files})
    rubric = ("Compare A/B on a 0–10 scale for plausible shapes, materials, physical lighting and composition. "
              "Score both sides independently; do not infer or record authorship. Use all listed pairs. "
              "Return version=1, packet, and reviewers [{id, kind: human or model, blinded: true, "
              "scores: {PAIR_ID: {A: NUMBER, B: NUMBER}}}]. Use distinct independent reviewers.\n")
    (blind / "instructions.txt").write_text(rubric, encoding="utf-8")
    write_json(out / "private-key.json", {"version": 1, "packet": packet, "sessions": sessions,
               "pairs": index, "measurements": measurements})
    return len(index)


def verified_score(root):
    sessions, measurements, comparisons = load_intake(evidence_file(root, "intake.json"))
    key = read_json(evidence_file(root, "pack/private-key.json"))
    blind = read_json(evidence_file(root, "pack/blind/pairs.json"))
    if (key["sessions"] != sessions or key["measurements"] != measurements
        or blind["packet"] != key["packet"] or packet_id(blind["pairs"]) != key["packet"] or blind["pairs"].keys() != key["pairs"].keys()):
        raise UsageError("blind packet or answer key no longer matches intake")
    expected = Counter((task, hashlib.sha256(rendered_pair_image(photo)).hexdigest(), hashlib.sha256(rendered_pair_image(ref)).hexdigest())
                       for task, photo, ref in comparisons)
    actual = Counter()
    for alias, item in key["pairs"].items():
        if len(alias) != 20 or any(ch not in "0123456789abcdef" for ch in alias) or item["candidate"] not in "AB" or len(item["candidate"]) != 1:
            raise UsageError("malformed blind pair")
        hashes = [file_sha(evidence_file(root, f"pack/blind/{alias}/{side}.png")) for side in "AB"]
        if hashes != blind["pairs"][alias]:
            raise UsageError("blind pair checksum mismatch")
        candidate = "AB".index(item["candidate"])
        actual[item["case"], hashes[candidate], hashes[1 - candidate]] += 1
    if actual != expected:
        raise UsageError("blind pairs do not correspond to intake candidates and references")
    return tally(key, read_json(evidence_file(root, "reviews.json")))


def tally(key, review):
    authored = cases()
    pair_map, metrics = key["pairs"], key["measurements"]
    if (key.get("version") != 1 or review.get("version") != 1 or not key["packet"] or key["packet"] != review["packet"]
            or len(pair_map) != 7 * len(authored) or metrics.keys() != authored.keys()):
        raise UsageError("review packet does not match this benchmark")
    reviewers, kinds = set(), []
    grouped = {task: [] for task in authored}
    counts = {task: 0 for task in authored}
    for item in pair_map.values():
        counts[item["case"]] += 1
        if item["candidate"] not in ("A", "B"):
            raise UsageError("invalid answer key")
    if any(count != 7 for count in counts.values()):
        raise UsageError("all cases must include all seven views")
    for reviewer in review["reviewers"]:
        identity, kind = reviewer["id"], reviewer["kind"]
        if (not isinstance(identity, str) or not identity.strip() or identity in reviewers or identity in key["sessions"]
                or kind not in ("human", "model") or reviewer.get("blinded") is not True or reviewer["scores"].keys() != pair_map.keys()):
            raise UsageError("reviewer must be independent, blind and cover exactly the full packet")
        reviewers.add(identity)
        kinds.append(kind)
        for pair, sides in reviewer["scores"].items():
            if sides.keys() != {"A", "B"} or any(type(v) not in (int, float) or not 0 <= v <= 10 for v in sides.values()):
                raise UsageError("both scores must be 0–10 numbers")
            answer = pair_map[pair]
            side = answer["candidate"]
            grouped[answer["case"]].append((sides[side], sides["B" if side == "A" else "A"]))
    if "human" not in kinds and kinds.count("model") < 2:
        raise UsageError("need at least one human or at least two independent models")
    scores = {task: {"candidate": statistics.mean(c for c, _ in pairs), "reference": statistics.mean(r for _, r in pairs),
                     **metrics[task]} for task, pairs in grouped.items()}
    means = {variant: statistics.mean(scores[task]["candidate"] for task in authored if authored[task]["variant"] == variant)
             for variant in VARIANTS}
    average = statistics.mean(means.values())
    gap = abs(means["detailed"] - means["short"])
    calibrated = all(case["objective"] is not None and case["objective"]["total"] > 0 for case in scores.values())
    performance = all(case["performance"]["ok"] for case in scores.values())
    return {"ok": average >= 7.5 and gap < 1.0 and calibrated and performance, "average": average, "gap": gap, "means": means,
            "calibrated": calibrated, "performance": performance, "cases": scores}


def main(args):
    parser = Parser(prog="nova lookbench", description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    prompts = sub.add_parser("prompts")
    prompts.add_argument("--out", required=True, type=Path)
    measured = sub.add_parser("capture")
    measured.add_argument("case", choices=sorted(cases()))
    measured.add_argument("project", type=Path)
    measured.add_argument("--out", required=True, type=Path)
    pack = sub.add_parser("pack")
    pack.add_argument("intake", type=Path)
    pack.add_argument("--out", required=True, type=Path)
    scores = sub.add_parser("score")
    scores.add_argument("key", type=Path)
    scores.add_argument("review", type=Path)
    action_help = {"prompts": prompts, "capture": measured, "pack": pack, "score": scores}
    if args.rest and args.rest[-1] in ("-h", "--help"):
        if len(args.rest) == 1 or (len(args.rest) == 2 and args.rest[0] in action_help):
            (parser if len(args.rest) == 1 else action_help[args.rest[0]]).print_help(file=sys.stderr)
            return summary("lookbench", "help", 0)
    try:
        opts = parser.parse_args(args.rest)
        if opts.action == "score":
            result = tally(read_json(opts.key), read_json(opts.review))
            return summary("lookbench", "ok" if result["ok"] else "below-target", 0 if result["ok"] else EXIT_TARGET_MISSED, **result)
        out = new_output(opts.out)
        if opts.action == "prompts":
            return summary("lookbench", "ok", 0, cases=export_prompts(out), output=str(out))
        if opts.action == "pack":
            return summary("lookbench", "ok", 0, pairs=prepare(opts.intake.resolve(), out), blind=str(out / "blind"), key=str(out / "private-key.json"))
        row = capture(opts.case, opts.project.resolve(), out)
        perf = case_performance(row)
        return summary("lookbench", "ok" if perf["ok"] else "performance-failed", 0 if perf["ok"] else EXIT_TARGET_MISSED,
                       evidence=str(out / "case.json"), performance=perf)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        log(str(exc))
        return summary("lookbench", "invalid-evidence", EXIT_USAGE, message=str(exc))
    except (RuntimeError, ImportError) as exc:
        log(str(exc))
        return summary("lookbench", "error", EXIT_ERROR, message=str(exc))
