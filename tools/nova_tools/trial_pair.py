"""Optional, local A/B handoff of two trial captures. Only submitted still ratings are summarized; never infer independence."""
import hashlib
import io
import json
from pathlib import Path
import re
import secrets
import zipfile

from .contracts import UsageError


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _capture(attempt):
    # Decode exactly the bytes checked against the archive. Never share original PNG chunks or filenames.
    try:
        from PIL import Image
    except ImportError as exc:
        raise UsageError("trial image review requires Pillow, like nova shots") from exc
    source = Path(attempt["capture"]).read_bytes()
    if _sha(source) != attempt["capture_sha256"]:
        raise UsageError("trial capture changed during review")
    try:
        with Image.open(io.BytesIO(source), formats=["PNG"]) as image:
            if source[24:25] != b"\x08" or image.mode not in ("RGB", "RGBA") or image.n_frames != 1 or any(
                    key in image.info for key in ("icc_profile", "transparency", "gamma", "exif")):
                raise UsageError("review needs an ordinary single-frame engine RGB(A) PNG without profile or orientation overrides")
            image.load()
            if image.mode == "RGBA" and image.getextrema()[3] != (255, 255):
                raise UsageError("review needs an opaque capture; cannot silently flatten alpha")
            clean = Image.new("RGB", image.size)
            clean.paste(image.convert("RGB"))
            stream = io.BytesIO()
            clean.save(stream, format="PNG")
            return stream.getvalue(), list(image.size)
    except UsageError:
        raise
    except (Image.DecompressionBombError, OSError, SyntaxError, ValueError) as exc:
        raise UsageError("invalid trial capture for review: " + str(exc)) from exc


def _candidates(view):
    comparison = view["first_to_latest_delivery"]
    if not comparison or not comparison["coverage_known"] or comparison["from"] >= comparison["to"]:
        raise UsageError("review requires a retained candidate and a later delivery with comparable history (schema 3 or later)")
    rows = [view["attempts"][comparison[key] - 1] for key in ("from", "to")]
    if not all(row["capture"] for row in rows):
        raise UsageError("missing review capture")
    return rows


def _packet(view, rows, packet):
    comparison = view["first_to_latest_delivery"]
    sides, sources = {}, {}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for side, row in zip("AB", rows):
            data, size = _capture(row)
            sides[side] = {"sha256": _sha(data), "size_px": size}
            sources[side] = {key: row[key] for key in ("attempt", "report_sha256", "capture_sha256", "passed", "delivery")}
            archive.writestr(zipfile.ZipInfo(side + ".png"), data)
        manifest = {"schema": 1, "packet": packet, "scope": "two still captures only", "images": sides}
        archive.writestr(zipfile.ZipInfo("pair.json"), json.dumps(manifest, indent=2) + "\n")
    payload = buffer.getvalue()
    receipt = {"packet": packet, "archive_sha256": _sha(payload), "same_pixels": sides["A"] == sides["B"],
               "same_size": sides["A"]["size_px"] == sides["B"]["size_px"],
               "first_runnable": comparison["from"], "latest_delivery": comparison["to"],
               "conditions": {key: comparison[key] for key in ("same_runtime", "same_replay", "same_events", "same_ordered_checks")},
               "independent_evaluation": False, "scores": None}
    private = {**receipt, "schema": 1, "request_sha256": view["request_sha256"], "recorded_version": view["recorded_version"],
               "after_latest_delivery": view["after_latest_delivery"], "sources": sources}
    return receipt, private, payload


def export_pair(project, view, destination):
    """Export only the first runnable candidate and latest actual delivery, never a hand-picked retry."""
    out = destination.resolve()
    if out.is_relative_to(project) or out.exists() or destination.is_symlink():
        raise UsageError("--review-pair needs a new directory outside the project or selected archive")
    rows = _candidates(view)
    secrets.SystemRandom().shuffle(rows)
    receipt, private, payload = _packet(view, rows, secrets.token_hex(16))
    out.mkdir(parents=True)
    mapping = (json.dumps(private, indent=2) + "\n").encode()
    with (out / "private.json").open("xb") as f:
        f.write(mapping)
    with (out / "pair.zip").open("xb") as f:
        f.write(payload)
    return {**receipt, "private_sha256": _sha(mapping), "share_after_pixel_review": str(out / "pair.zip"), "keep_private": str(out / "private.json")}


def _document(path):
    def unique(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise UsageError("duplicate JSON field in review data")
        return fields
    try:
        raw = path.read_bytes()
        doc = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique)
    except (ValueError, RecursionError) as exc:
        raise UsageError("invalid review JSON") from exc
    if not isinstance(doc, dict) or type(doc.get("schema")) is not int or doc["schema"] != 1:
        raise UsageError("review data requires schema 1")
    return doc, _sha(raw)


def _verify_handoff(project, view, directory):
    out = directory.resolve()
    if out.is_relative_to(project) or not out.is_dir() or directory.is_symlink():
        raise UsageError("--review-results requires an existing handoff outside the project or archive")
    for name in ("private.json", "pair.zip"):
        path = out / name
        if not path.is_file() or path.resolve() != path:
            raise UsageError("review needs ordinary pair.zip and private.json files")
    private, receipt_hash = _document(out / "private.json")
    packet = private.get("packet")
    if not isinstance(packet, str) or not re.fullmatch("[0-9a-f]{32}", packet):
        raise UsageError("invalid review packet")
    rows = _candidates(view)
    if not isinstance(private.get("sources"), dict) or not isinstance(private["sources"].get("A"), dict):
        raise UsageError("missing review mapping")
    if private["sources"]["A"].get("attempt") == rows[1]["attempt"]:
        rows.reverse()
    # Rebuild with the supplied permutation, never reshuffle or trust the archive's self-description.
    receipt, expected, payload = _packet(view, rows, packet)
    # Further failed attempts don't change the two images. Only allow the original contiguous prefix.
    later = private.get("after_latest_delivery")
    if isinstance(later, list):
        expected["after_latest_delivery"] = expected["after_latest_delivery"][:len(later)]
    if json.dumps(private, sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise UsageError("private mapping or source history differs from the selected candidate and latest delivery")
    archive = out / "pair.zip"
    if archive.stat().st_size != len(payload) or archive.read_bytes() != payload:
        raise UsageError("review archive does not match this export; verify the original files and PNG encoder")
    return out, receipt, receipt_hash, rows


def _responses(folder, receipt, rows):
    if folder.resolve() != folder or folder.is_symlink() or (folder.exists() and not folder.is_dir()):
        raise UsageError("responses must be an ordinary directory")
    answers, hashes = {}, []
    rubric = None
    for path in sorted(folder.iterdir()) if folder.exists() else ():
        if path.resolve() != path or not path.is_file() or path.suffix.lower() != ".json":
            raise UsageError("responses must contain only ordinary JSON files")
        doc, digest = _document(path)
        if (set(doc) != {"schema", "packet", "archive_sha256", "reviewer", "criterion", "scale", "A", "B"} or
                doc["packet"] != receipt["packet"] or doc["archive_sha256"] != receipt["archive_sha256"]):
            raise UsageError("incomplete response or response for another packet")
        code = doc["reviewer"]
        if not isinstance(code, str) or not re.fullmatch("[A-Za-z0-9_-]{1,64}", code) or code.lower() in answers:
            raise UsageError("each response needs a distinct anonymous reviewer code")
        scale, criterion = doc["scale"], doc["criterion"]
        if (not isinstance(criterion, str) or not criterion.strip() or not criterion.isprintable() or len(criterion) > 500 or
                not isinstance(scale, list) or len(scale) != 2 or not all(type(n) is int for n in scale) or
                not 0 <= scale[0] < scale[1] <= 100 or
                any(type(doc[side]) is not int or not scale[0] <= doc[side] <= scale[1] for side in "AB")):
            raise UsageError("use one named criterion and paired integer scores on a declared scale within 0..100")
        if rubric is not None and rubric != (criterion, scale):
            raise UsageError("responses use different criteria or scales")
        rubric = (criterion, scale)
        answers[code.lower()] = {row["attempt"]: doc[side] for side, row in zip("AB", rows)}
        hashes.append(digest)
    return answers, hashes, rubric


def review_results(project, view, directory):
    """Recheck the exact export and aggregate paired, caller-supplied visual ratings only."""
    out, receipt, receipt_hash, rows = _verify_handoff(project, view, directory)
    answers, hashes, rubric = _responses(out / "responses", receipt, rows)
    first, last = receipt["first_runnable"], receipt["latest_delivery"]
    scores = None
    if answers:
        count = len(answers)
        pairs = [(answer[first], answer[last]) for answer in answers.values()]
        scores = {"criterion": rubric[0], "scale": rubric[1],
                  "first_mean": sum(a for a, b in pairs) / count, "delivery_mean": sum(b for a, b in pairs) / count,
                  "paired_delta_mean": sum(b - a for a, b in pairs) / count,
                  "delivery_higher": sum(b > a for a, b in pairs), "equal": sum(b == a for a, b in pairs),
                  "first_higher": sum(b < a for a, b in pairs)}
    return {**receipt, "scope": "submitted paired still ratings only; no gameplay or quality verdict",
            "responses": len(answers), "scores": scores, "private_sha256": receipt_hash,
            "response_sha256": sorted(hashes), "reviewer_identity_verified": False, "blinding_verified": False,
            "complete_panel_verified": False}
