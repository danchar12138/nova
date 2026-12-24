"""Read-only comparison of recorded local attempts. No authorship or quality inference."""
from collections import Counter
import json
import re

from .cmd_shots import UsageError, read_json
from .project_inputs import file_digest


def validate_usage(value, previous):
    """One incremental, caller-declared receipt. Unknown is not zero; no currency conversion."""
    allowed = {"id", "source", "currency", "amount_micros", "input_tokens", "output_tokens", "tool_calls"}
    if not isinstance(value, dict) or set(value) - allowed:
        raise UsageError("usage needs a single incremental receipt with known fields")
    for name in ("id", "source", "currency"):
        if not isinstance(value.get(name), str) or not value[name].strip():
            raise UsageError(f"usage.{name} needs nonempty text")
    if not re.fullmatch("[A-Z]{3}", value["currency"]):
        raise UsageError("usage.currency needs three uppercase letters")
    for name in ("amount_micros", "input_tokens", "output_tokens", "tool_calls"):
        if name == "amount_micros" or name in value:
            if type(value.get(name)) is not int or value[name] < 0:
                raise UsageError(f"usage.{name} needs a nonnegative integer")
    if any((row.get("declared_usage") or {}).get("id") == value["id"] for row in previous):
        raise UsageError("usage.id already recorded for this request and version")
    return value


def validate_links(plan, brief):
    ids = {item["id"] for item in brief["requirements"]}
    for index, check in enumerate(plan["checks"]):
        links = check.get("requirement_ids", [])
        if (not isinstance(links, list) or any(not isinstance(key, str) or key not in ids for key in links)
                or len(links) != len(set(links))):
            raise UsageError(f"checks[{index}].requirement_ids must be distinct requirement IDs from brief.json")


def usage_summary(rows):
    amounts, missing = Counter(), []
    for row in rows:
        value = row.get("declared_usage") if row.get("schema") in (4, 5, 6) else None
        if value is None:
            missing.append(row["attempt"])
        else:
            amounts[value["currency"]] += value["amount_micros"]
    return {"scope": "caller-declared increments, not verified billing or full session cost",
            "reported_micros_by_currency": dict(amounts), "missing_attempts": missing,
            "all_attempts_reported": bool(rows) and not missing}


def check_changes(before, after):
    """Multiset diff: changing an expectation is a removal and an addition, even at the same frame."""
    def keys(plan):
        return [json.dumps({k: c[k] for k in ("frame", "eval", "equals")}, sort_keys=True,
                           separators=(",", ":"), allow_nan=False) for c in plan["checks"]]
    a, b = keys(before), keys(after)
    def unpack(diff):
        return [{"check": json.loads(key), "count": count} for key, count in diff.items()]
    return {"same_ordered_checks": a == b, "removed": unpack(Counter(a) - Counter(b)),
            "added": unpack(Counter(b) - Counter(a)), "same_events": json.dumps(before["events"], sort_keys=True) == json.dumps(after["events"], sort_keys=True)}


def compare(first, target, plans):
    if first is None or target is None:
        return None
    a, b = first["attempt"], target["attempt"]
    if a not in plans or b not in plans:
        return {"from": a, "to": b, "coverage_known": False}
    left, right = first["source"], target["source"]
    files = sorted(key for key in left.keys() | right.keys() if left.get(key) != right.get(key))
    replay_paths = {first["replay_path"]} if first["replay_path"] == target["replay_path"] else set()
    return {"from": a, "to": b, "coverage_known": True, "changed_files": files,
            "changed_outside_replay": [p for p in files if p not in replay_paths],
            "same_replay": first["replay_sha256"] == target["replay_sha256"],
            "same_runtime": first["runtime_sha256"] == target["runtime_sha256"],
            "same_capture": (first["capture_sha256"] == target["capture_sha256"]
                             if first["capture_sha256"] and target["capture_sha256"] else None),
            **check_changes(plans[a], plans[b])}


def replay_receipt(row):
    """Runtime-observed dispatch counts, not proof that gameplay reacted to the input."""
    if row.get("schema") not in (5, 6):
        return None
    report = row["result"].get("replay")
    if not isinstance(report, dict):
        return None
    fields = ("protocol", "events_planned", "events_queued", "checks_planned", "checks", "complete")
    if row["schema"] >= 6:
        fields += ("events_frame_ack",)
    return {key: report.get(key) for key in fields}


def audit(root, reports):
    """Index the complete request history, including unsuccessful attempts after delivery."""
    attempts, plans = [], {}
    first = next((r for r in reports if r["runnable"]), None)
    delivered = [row for row in reports if row.get("delivery")]
    latest_delivery = delivered[-1] if delivered else None
    for row in reports:
        number = row["attempt"]
        folder = root / f"{number:06d}"
        item = {k: row.get(k) for k in ("attempt", "passed", "runnable", "delivery", "findings", "runtime_sha256",
                                         "replay_sha256", "capture_sha256", "elapsed_s", "declared_usage")}
        item.update(gpu_command_errors=row.get("result", {}).get("gpu_command_errors"), replay_receipt=replay_receipt(row), source=str(folder / "source"), log=str(folder / "engine.log") if (folder / "engine.log").is_file() else None,
                    log_sha256=row.get("log_sha256"), schema=row.get("schema", 1),
                    report=str(folder / "report.json"), report_sha256=file_digest(folder / "report.json"),
                    capture=str(folder / "capture.png") if row.get("capture_sha256") else None,
                    requirements=None, unmapped_checks=None, unlinked_requirements=None)
        if row.get("schema") not in (4, 5, 6):
            item["declared_usage"] = None
        if row.get("schema") in (3, 4, 5, 6):
            source = folder / "source"
            plan = plans[number] = read_json(source / row["replay_path"])
            brief = read_json(source / "brief.json")
            links = {r["id"]: [] for r in brief["requirements"]}
            unmapped = []
            issues = {f["index"] for f in row["findings"] if f["kind"] == "replay_check"}
            for index, check in enumerate(plan["checks"]):
                ids = check.get("requirement_ids", []) if row["schema"] >= 4 else []
                if not ids:
                    unmapped.append(index)
                for key in ids:
                    links[key].append(index)
            item["requirements"] = [{**r, "check_indices": links[r["id"]],
                                     "failed_or_missing": sorted(issues.intersection(links[r["id"]]))}
                                    for r in brief["requirements"]]
            item["unmapped_checks"] = unmapped
            item["unlinked_requirements"] = [key for key, indices in links.items() if not indices]
        attempts.append(item)
    return {"observation_only": True, "independent_evaluation": False,
            "recorded_version": reports[0]["version"] if reports else None,
            "request_sha256": reports[0]["request_sha256"] if reports else None,
            "history_root": str(root),
            "scope": "recorded trials for one request and source version; links are authored, not proof of fulfillment",
            "attempts": attempts, "usage": usage_summary(reports),
            "failed_attempts": [r["attempt"] for r in reports if r.get("passed") is False],
            "recorded_trial_elapsed_s": (round(sum(r["elapsed_s"] for r in reports), 4)
                                         if reports and all(r.get("elapsed_s") is not None for r in reports) else None),
            "first_runnable": first["attempt"] if first else None,
            "first_passed": next((r["attempt"] for r in reports if r.get("passed")), None),
            "deliveries": [r["attempt"] for r in delivered],
            "after_latest_delivery": [r["attempt"] for r in reports if latest_delivery and r["attempt"] > latest_delivery["attempt"]],
            "first_to_each_delivery": [compare(first, row, plans) for row in delivered],
            "first_to_latest_delivery": compare(first, latest_delivery, plans),
            "first_to_latest_attempt": compare(first, reports[-1] if reports else None, plans)}
