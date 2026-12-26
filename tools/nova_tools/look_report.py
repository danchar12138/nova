"""Evidence rows and comparisons, deliberately separate from metric extraction."""
import numpy as np

from .look_image import FRAME, SCALES, calibration_values


def compare(measured, reference):
    a, b = calibration_values(measured), calibration_values(reference)
    for metric in ("dark", "mid", "bright"):
        a[metric], b[metric] = measured["exposure"][metric], reference["exposure"][metric]
    for key in ("chroma_mean", "palette_delta_e76", "saturation_high"):
        a[key], b[key] = measured["color"][key], reference["color"][key]
    for step, ma, mb in zip(SCALES, measured["detail"], reference["detail"]):
        a[f"detail_{step}px"], b[f"detail_{step}px"] = ma, mb
    return {"global": {k: {"delta": v - b[k], "ratio": v / b[k] if b[k] != 0 else None, "reference": b[k]}
                       for k, v in a.items() if v is not None and b[k] is not None},
            "regions": [{"box": x["box"], "ref_box": y["box"], "detail_ratio": [m/n if m is not None and n else None
                         for m, n in zip(x["detail"], y["detail"])], "repeat_delta": x["repeat_score"]-y["repeat_score"]}
                        for x, y in zip(measured["regions"], reference["regions"])],
            "palette_delta_e76_to_ref": sum(c["weight"] * min(float(np.linalg.norm(np.subtract(c["lab"], r["lab"])))
                     for r in reference["color"]["clusters"]) for c in measured["color"]["clusters"]),
            "unavailable": {"material": "no reference material ids", "depth": "no reference depth",
                            "scale": "no known dimensions and reference camera", "contact": "no reference AO/instance/depth",
                            "motion": "reference is a still", "subject": "no annotated reference subject"}}


def score_rows(m, geometry, motion, limits):
    rows = []

    def add(metric, region, status, note, value=None, **extra):
        rows.append({"metric": metric, "box": region, "status": status, "evidence": note, "value": value, **extra})

    def threshold(metric, region, value, note):
        if value is None:
            add(metric, region, "unavailable", note)
            return
        limit = limits.get(metric)
        inside = limit is None or ((limit[0] is None or value >= limit[0]) and (limit[1] is None or value <= limit[1]))
        add(metric, region, "measured" if limit is None else "within-cohort" if inside else "outside-cohort", note, value, limits=limit)

    v = calibration_values(m)
    threshold("spectrum_slope", FRAME, v["spectrum_slope"], "Inspect the finest readable material edge and the gray version; added grain can fool the slope.")
    for i, step in enumerate(SCALES):
        cells = [r for r in m["regions"] if r["detail"][i] is not None]
        low = min(cells, key=lambda r: r["detail"][i]) if cells else None
        key = f"detail_{step}px_p20"
        threshold(key, low["box"] if low else FRAME, v[key],
                  f"Lowest-energy tile at {step} analysis pixels; check whether this is intentional negative space or a missing detail layer.")
    repeat = m["repetition"]
    threshold("repeat_score", repeat["box"], repeat["repeat_score"], f"High-pass autocorrelation plus patch match; offset (analysis pixels): {repeat['offset_px']}.")
    e = m["exposure"]
    for k in ("black_clip", "white_clip", "channel_high_clip"):
        worst = max(m["regions"], key=lambda r: r[k])
        threshold(k, worst["box"], e[k], "Global clipped fraction; box marks the worst tile. Inspect exposure and tone mapping.")
    add("luma_structure", FRAME, "measured", "Check the dark, mid and bright balance in the clay image.", {k: e[k] for k in ("dark", "mid", "bright")})
    contrast = m["subject_contrast"]
    add("subject_contrast", contrast["box"] if contrast else FRAME, "measured" if contrast else "unavailable",
        "Subject-box vs. remaining frame median luma; provide an annotated subject box for this measurement.", contrast and contrast["delta"])
    threshold("saturation_p95", FRAME, v["saturation_p95"], "Inspect highly saturated material and light sources separately.")
    palette = m["color"]["palette_delta_e76"]
    add("palette", FRAME, "measured" if palette is not None else "unavailable", "Weighted nearest brief swatch in CIE Lab; supply an sRGB brief palette.", palette)
    g = geometry or {}
    for mat in g.get("material") or []:
        add("material_entropy", mat["box"], "review", f"Material slot {mat['slot']}; check uniform color against the intended material, not against arbitrary noise.",
            {k: mat[k] for k in ("luma_bits", "chroma_bits")})
    if not g.get("material"):
        add("material_entropy", FRAME, "unavailable", "Needs a visible per-pixel material ID capture.")
    for c in (g.get("clones") or [])[:5]:
        add("cone_like_clone" if c["tapered_pair"] else "silhouette_clone", c["boxes"][0], "review",
            "Near-identical instance silhouettes; check the paired region. Similar geometry can be intentional.", c["mask_iou"], paired_box=c["boxes"][1])
    if g.get("clones") is None:
        add("silhouette_clone", FRAME, "unavailable", "Needs a visible per-pixel instance ID capture.")
    depth = g.get("depth")
    if depth:
        for k in ("contrast", "saturation"):
            add(f"air_{k}", depth["bins"][-1]["box"], "review", "Compare far vs. near; depth bins can contain different materials and illumination.", depth[k])
    else:
        add("air_perspective", FRAME, "unavailable", "Needs at least three occupied depth ranges.")
    for s in g.get("scale") or []:
        add("scale", s["box"], "review" if s["height_m"] is not None else "unavailable",
            f"{s['name']}: projected height assumes an upright fully visible instance and eye-level camera.", s["height_m"], expected=s.get("expected_m"))
    if not g.get("scale"):
        add("scale", FRAME, "unavailable", "Needs axial depth, instance IDs, camera FOV and a known-height anchor.")
    contact = g.get("contact")
    if contact:
        worst = min(contact["samples"], key=lambda s: s["ao_drop"] if s["ao_drop"] is not None else s["luma_drop"])
        add("contact", worst["box"], "review", "Same-receiver contact vs lateral AO and luma; darkening is a shadow proxy, not a separated shadow buffer.",
            {k: contact[k] for k in ("ao_presence", "shadow_proxy_presence")})
    else:
        add("contact", FRAME, "unavailable", "Needs an instance bottom against a visible depth-matched receiver.")
    if motion:
        add("motion", motion["box"], "review", "Local optical-flow power after removing common translation; fixed camera recommended.", motion["bands"])
    else:
        add("motion", FRAME, "unavailable", "Needs a consecutive frame sequence with enough tracked detail.")
    return rows
