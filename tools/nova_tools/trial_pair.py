"""Optional, local A/B handoff of two trial captures. No scoring or independence inference."""
import hashlib
import io
import json
from pathlib import Path
import secrets
import zipfile

from .cmd_shots import UsageError


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _capture(attempt):
    # Decode exactly the bytes checked against the archive. Never share original PNG chunks or filenames.
    try:
        from PIL import Image
    except ImportError as exc:
        raise UsageError("--review-pair requires Pillow, like nova shots") from exc
    source = Path(attempt["capture"]).read_bytes()
    if _sha(source) != attempt["capture_sha256"]:
        raise UsageError("trial capture changed during export")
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


def export_pair(project, view, destination):
    """Export only the original first runnable candidate and latest actual delivery, never a hand-picked retry."""
    out = destination.resolve()
    if out.is_relative_to(project) or out.exists() or destination.is_symlink():
        raise UsageError("--review-pair needs a new directory outside the project or selected archive")
    comparison = view["first_to_latest_delivery"]
    if not comparison or not comparison["coverage_known"] or comparison["from"] >= comparison["to"]:
        raise UsageError("review requires a retained candidate and a later delivery with comparable history (schema 3 or later)")
    rows = [view["attempts"][comparison[key] - 1] for key in ("from", "to")]
    if not all(row["capture"] for row in rows):
        raise UsageError("missing review capture")
    secrets.SystemRandom().shuffle(rows)
    sides, sources = {}, {}
    packet = secrets.token_hex(16)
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
    out.mkdir(parents=True)
    with (out / "private.json").open("xb") as f:
        f.write((json.dumps(private, indent=2) + "\n").encode())
    with (out / "pair.zip").open("xb") as f:
        f.write(payload)
    return {**receipt, "share_after_pixel_review": str(out / "pair.zip"), "keep_private": str(out / "private.json")}
