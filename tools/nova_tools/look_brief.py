"""Text-to-brief rules and validation; no model, GPU, or third-party packages required."""
import math
import re
import unicodedata

from .cmd_shots import UsageError, read_json, validate_plan
from .common import REPO

LOOK = REPO / "docs" / "look"
CATALOG = LOOK / "implicit" / "catalog.json"
DECLINATION_DEG = {"winter": -23.44, "spring": 0.0, "summer": 23.44, "autumn": 0.0}
ROUTES = {"procedural", "import", "generated", "mixed"}
# Order doubles as the shot list order. Distances and subject heights are planning anchors, not camera positions.
SHOTS = (
    ("hero-main", "hero", "Main subject and foreground lead-in", 40, 1, .38),
    ("hero-reverse", "hero", "Reverse angle to expose silhouette and supporting environment", 55, 1.18, .32),
    ("establishing", "establishing", "Elevated view of the site and near/middle/far layers", 24, 1.65, .46),
    ("eye-level", "eye-level", "Eye height on the primary path or room entry", 35, .7, .30),
    ("material-detail", "detail", "Close camera at a representative surface transition", 70, .10, .58),
    ("backlit", "backlit", "Look toward the dominant light from its shaded side", 45, .95, .28),
    ("alternate-light", "alternate-light", "Main framing under a different sun or practical-light angle", 40, 1, .38),
)
SCALE_KEYS = ("world_m", "eye_height_m", "main_distance_m", "far_m")
REFERENCE_METRICS = {"luma_structure", "subject_contrast", "detail", "repeat_score", "palette", "black_clip", "white_clip", "air_contrast"}


def catalog():
    return read_json(CATALOG)


def normalized(text):
    return unicodedata.normalize("NFKC", text).casefold()


def matches(text, terms):
    hits = []
    for term in terms:
        word = normalized(term)
        # Unicode word boundaries would reject an ASCII word next to a Chinese character.
        pattern = rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])" if word.isascii() else re.escape(word)
        positions = [m.start() for m in re.finditer(pattern, text)]
        if positions:
            hits.append((positions[0], term))
    return sorted(hits)


def first_choice(text, vocabulary, fallback):
    matched = [(p, v) for v, terms in vocabulary.items() for p, _ in matches(text, terms)]
    return min(matched)[1] if matched else fallback


def requirements(data, domains, text):
    origin_rows = [("common", data["common"])] + [(d, data["domains"][d]["needs"]) for d in domains]
    for c in data["conditions"]:
        if c.get("domain", domains[0]) in domains and matches(text, c["terms"]):
            origin_rows.append((c["id"], c["needs"]))
    return [{"id": i, "tier": tier, "layer": layer, "operator": op, "action": a, "evidence": e, "source": source}
            for source, rows in origin_rows for i, tier, layer, op, a, e in rows]


def solar_elevation(latitude_deg, season, local_solar_hour):
    lat, dec, hour = map(math.radians, (latitude_deg, DECLINATION_DEG[season], 15*(local_solar_hour-12)))
    sine = math.sin(lat)*math.sin(dec) + math.cos(lat)*math.cos(dec)*math.cos(hour)
    return math.degrees(math.asin(max(-1, min(1, sine))))


def low_sun_hour(latitude_deg, season, afternoon):
    lat, dec = map(math.radians, (latitude_deg, DECLINATION_DEG[season]))
    cos_hour = (math.sin(math.radians(8)) - math.sin(lat)*math.sin(dec)) / (math.cos(lat)*math.cos(dec))
    hours = math.degrees(math.acos(max(-1, min(1, cos_hour)))) / 15
    return 12 + hours if afternoon else 12 - hours


def fov_deg(focal_mm, sensor_mm):
    return math.degrees(2 * math.atan(sensor_mm / (2*focal_mm)))


def compile_brief(request, override=None, data=None, *, guidance=None):
    """Use open intent by default. Domain inference requires explicit opt-in."""
    if guidance is None and not override:
        from .task_brief import compile_task
        return compile_task(request)
    if guidance not in (None, "domains"):
        raise UsageError(f"unknown guidance: {guidance}")
    return compile_guided_brief(request, override, data if data is not None else catalog())


def compile_guided_brief(request, override, data):
    text = normalized(request)
    hits = {d: [term for _, term in matches(text, v["terms"])] for d, v in data["domains"].items()}
    detected = sorted((matches(text, v["terms"])[0][0], d) for d, v in data["domains"].items() if hits[d])
    domains = list(dict.fromkeys(override or [d for _, d in detected]))
    if not domains:
        raise UsageError("no supported scene domain in request; specify --domain nature, indoor, or city")
    primary = "indoor" if "indoor" in domains else domains[0]
    base = data["domains"][primary]
    world, eye, main, far = base["scale_m"]
    # A mixed brief still needs the outdoor world in the establishing shot, but interior lenses target the room.
    world = max(data["domains"][d]["scale_m"][0] for d in domains)
    far = max(data["domains"][d]["scale_m"][3] for d in domains)
    req = requirements(data, domains, text)
    conditional = {x["source"] for x in req}
    season = first_choice(text, data["season_terms"], "autumn")
    moment = first_choice(text, data["moments"], "noon")
    latitude = 42.0  # Northern hemisphere design proxy, not a claimed location.
    hour = round(low_sun_hour(latitude, season, moment == "dusk"), 4) if moment in ("dawn", "dusk") else {"noon": 12, "afternoon": 15, "night": 23}[moment]
    fog, wet, snow = (k in conditional for k in ("fog", "wet", "snow"))
    after_rain = bool(matches(text, data["after_rain_terms"]))
    cloudy = wet or bool(matches(text, data["overcast_terms"]))
    cloud = .85 if cloudy else .3
    palette = list(base["palette"])
    if moment == "night":
        palette = ["#202736", palette[0], "#686C82", "#CC996F"]
    elif snow:
        palette = ["#485665", "#8D9298", "#B8C7D2", "#DFE2E3"]
    shots = []
    for i, role, intent, focal, multiplier, fraction in SHOTS:
        distance = max(.2, main*multiplier)
        if role == "establishing" and len(domains) > 1:
            distance = max(distance, min(world/12, far/4))
        sensor = 24.0
        visible_height = distance * sensor / focal
        shots.append({"id": i, "view": i, "role": role, "intent": intent, "focal_mm": focal, "sensor_height_mm": sensor,
                      "vertical_fov_deg": round(fov_deg(focal, sensor), 4), "distance_m": round(distance, 3),
                      "subject_height_m": round(visible_height*fraction, 3), "eye_height_m": eye if role == "eye-level" else None})
    layers = [{"id": f"L{i}", "steps": [{"requirement": r["id"], "operator": r["operator"],
               "action": r["action"], "evidence": r["evidence"]} for r in req if r["tier"] != "optional" and r["layer"] == f"L{i}"]}
              for i in range(10)]
    asset_rules = {"terrain": ("landform", "procedural"), "drainage": ("water and drainage", "procedural"),
                   "vegetation": ("vegetation", "mixed"), "scatter": ("props and debris", "mixed"),
                   "materials": ("surface materials", "mixed"), "architecture": ("structures", "mixed"),
                   "lighting": ("sky and lights", "procedural"), "motion": ("motion and sound", "mixed")}
    assets = [{"class": label, "route": route, "requirements": [r["id"] for r in req if r["operator"] == op and r["tier"] != "optional"],
               "provenance": "Record origin and license before importing, plus dimensions and material channels."}
              for op, (label, route) in asset_rules.items() if any(r["operator"] == op for r in req)]
    return {
        "version": 1, "request": request, "domains": domains, "primary_domain": primary,
        "assumptions": {"domain_origin": "override" if override else "keyword-match", "matched_terms": {d: hits[d] for d in domains},
                        "review": ["No geographic location was geocoded; climate and lighting are editable design assumptions.",
                                   "Use local solar time, not civil time. The season is representative, not a date.",
                                   "View names are intentions: implement and review the actual project cameras before capture."]},
        "geography": {"latitude_deg": latitude, "latitude_band": "midlatitude", "season": season,
                      "elevation_m": [1200, 2700] if snow else [20, 450] if "nature" in domains else [0, 160],
                      "lithology": "design proxy: mixed silicate rock; verify if region is specified",
                      "relative_humidity": .86 if wet or fog else .6},
        "lighting": {"moment": moment, "local_solar_hour": hour, "sun_elevation_deg": round(solar_elevation(latitude, season, hour), 2),
                     "cloud_cover": cloud, "fog_extinction_per_m": .012 if fog else .0008 if "nature" in domains else 0.0,
                     "after_rain": after_rain, "key_source": "practical/opening" if primary == "indoor" or moment == "night" else "sun and sky"},
        "scale": dict(zip(SCALE_KEYS, (world, eye, main, far))),
        "art_direction": {"adjectives": ["quiet", "layered"] if moment == "night" or fog else ["grounded", "legible"],
                          "value_key": "low with readable practical accents" if moment == "night" else "readable midtones with restrained highlights",
                          "color_key": "cool base with limited warm focal accent" if moment == "night" else "restrained local colors and separated light temperature"},
        "palette": palette, "shots": shots, "requirements": req, "layers": layers, "assets": assets,
        "performance": {"gpu_tier": "8 GiB desktop DXR GPU class", "resolution_px": [1920, 1080], "target_fps": 60, "vram_gib": 7,
                        "scope": "editable target; measure p50/p99/max and VRAM, no performance claim"},
        "references": [{"source": "designed, not a measured photo", "metric": "luma_structure", "region": "hero-main",
                        "comparison": "Check dark/mid/bright proportions against the locked light and palette."},
                       {"source": "designed, not a measured photo", "metric": "detail", "region": "material-detail",
                        "comparison": "Compare multi-scale gradient energy between material and a matching clay region."},
                       {"source": "designed, not a measured photo", "metric": "palette", "region": "hero-main",
                        "comparison": "Track weighted Lab distance to the selected swatches across revisions."}]
    }


def is_text(v):
    return isinstance(v, str) and bool(v.strip())


def num(v, lo, hi):
    return type(v) in (int, float) and lo <= v <= hi


def validate(brief, data=None):
    if isinstance(brief, dict) and type(brief.get("version")) is int and brief["version"] == 2:
        from .task_brief import validate_task
        return validate_task(brief)
    return validate_guided_brief(brief, data if data is not None else catalog())


def validate_guided_brief(brief, data):
    """Return field-specific failures for even partially edited JSON; never repair input silently."""
    errors = []

    def expect(ok, message):
        if not ok:
            errors.append(message)
        return bool(ok)

    if not isinstance(brief, dict):
        return ["brief: expected an object"]
    expect(type(brief.get("version")) is int and brief["version"] == 1, "version: expected 1")
    request = brief.get("request")
    expect(is_text(request), "request: preserve the original request")
    domains = brief.get("domains")
    domains_ok = expect(isinstance(domains, list) and bool(domains) and all(isinstance(d, str) and d in data["domains"] for d in domains)
                        and len(domains) == len(set(domains)), "domains: select distinct supported domains")
    expect(domains_ok and brief.get("primary_domain") in domains, "primary_domain: must be one of domains")

    def obj(k):
        v = brief.get(k)
        return v if expect(isinstance(v, dict), f"{k}: expected an object") else {}

    def items(owner, k):
        v = owner.get(k)
        if not expect(isinstance(v, list), f"{k}: expected an array"):
            return []
        expect(all(isinstance(x, dict) for x in v), f"{k}: expected object entries")
        return [x for x in v if isinstance(x, dict)]

    assumptions = obj("assumptions")
    expect(assumptions.get("domain_origin") in ("keyword-match", "override") and isinstance(assumptions.get("matched_terms"), dict), "assumptions: record selection provenance")
    geo = obj("geography")
    lat, season, elev = (geo.get(k) for k in ("latitude_deg", "season", "elevation_m"))
    lat_ok = expect(num(lat, -90, 90), "geography.latitude_deg: expected -90..90")
    season_ok = expect(isinstance(season, str) and season in DECLINATION_DEG, "geography.season: use a representative astronomical season")
    expect(isinstance(elev, list) and len(elev) == 2 and all(num(x, -500, 9000) for x in elev) and elev[0] <= elev[1], "geography.elevation_m: expected ordered bounds")
    expect(is_text(geo.get("latitude_band")) and is_text(geo.get("lithology")) and num(geo.get("relative_humidity"), 0, 1),
           "geography: latitude band, lithology and relative humidity 0..1 are required")
    light = obj("lighting")
    hour, sun, moment = (light.get(k) for k in ("local_solar_hour", "sun_elevation_deg", "moment"))
    hour_ok = expect(num(hour, 0, 24) and hour < 24, "lighting.local_solar_hour: expected 0 <= hour < 24")
    sun_ok = expect(num(sun, -90, 90), "lighting.sun_elevation_deg: expected -90..90")
    if lat_ok and season_ok and hour_ok and sun_ok:
        target = solar_elevation(lat, season, hour)
        expect(abs(sun-target) <= 1, f"lighting.sun_elevation_deg: expected {target:.2f} for the specified solar time, season and latitude")
        expect((moment == "night" and sun <= -6) or (moment in ("dawn", "dusk", "noon", "afternoon") and sun >= -6),
               "lighting.moment: conflicts with solar elevation")
        expect((moment != "dawn" or hour < 12) and (moment not in ("dusk", "afternoon") or hour > 12) and
               (moment != "noon" or abs(hour-12) <= 1), "lighting.moment: disagrees with local solar time")
    expect(num(light.get("cloud_cover"), 0, 1) and num(light.get("fog_extinction_per_m"), 0, 1) and
           type(light.get("after_rain")) is bool and is_text(light.get("key_source")), "lighting: cloud, fog, rain state and key source required")

    scale = obj("scale")
    world, eye, main, far = (scale.get(k) for k in SCALE_KEYS)
    scale_ok = expect(num(world, .1, 1e7) and num(eye, .1, 300) and num(main, .05, 1e7) and num(far, .1, 1e7)
                      and eye <= world and main <= min(world, far), "scale: expected eye and main distance inside the scene and main distance <= far")
    style = obj("art_direction")
    adjectives = style.get("adjectives")
    expect(isinstance(adjectives, list) and bool(adjectives) and all(is_text(x) for x in adjectives) and
           is_text(style.get("value_key")) and is_text(style.get("color_key")), "art_direction: adjectives, value_key and color_key are required")
    palette = brief.get("palette")
    expect(isinstance(palette, list) and 3 <= len(palette) <= 8 and all(isinstance(x, str) and re.fullmatch(r"#[a-fA-F0-9]{6}", x) for x in palette),
           "palette: expected 3..8 sRGB #RRGGBB swatches")

    ids = set()
    try:
        shots = validate_plan(brief)
    except UsageError as exc:
        expect(False, f"shots: {exc}")
        shots = []
    for s in shots:
        ident = s["id"]
        ids.add(ident)
        focal, sensor, dist, size, fov = (s.get(k) for k in ("focal_mm", "sensor_height_mm", "distance_m", "subject_height_m", "vertical_fov_deg"))
        expect(is_text(s.get("intent")), f"shots.{ident}.intent: required")
        if expect(num(focal, 4, 1200) and num(sensor, 4, 70) and num(dist, .05, 1e7) and num(size, .01, 1e7) and num(fov, 1, 179),
                  f"shots.{ident}: expected positive focal, sensor, distance and subject height in supported ranges"):
            expect(abs(fov - fov_deg(focal, sensor)) <= .1, f"shots.{ident}: FOV conflicts with sensor and focal length")
            expect(size <= dist*sensor/focal*(1 + 1e-6), f"shots.{ident}: subject height cannot fit perspective framing")
            if scale_ok:
                expect(dist <= far, f"shots.{ident}: distance exceeds far visibility")
        if s["role"] == "eye-level" and scale_ok:
            level = s.get("eye_height_m")
            expect(num(level, .1, 300) and abs(level-eye) <= .05, f"shots.{ident}: eye-level shot disagrees with eye height")

    expected = {r["id"]: r for r in requirements(data, domains, normalized(request))} if domains_ok and is_text(request) else {}
    registered = {}
    for r in items(brief, "requirements"):
        rid, layer, op, tier = (r.get(k) for k in ("id", "layer", "operator", "tier"))
        if not expect(is_text(rid) and rid not in registered, "requirements: invalid or duplicate id"):
            continue
        registered[rid] = r
        expect(isinstance(layer, str) and bool(re.fullmatch(r"L[0-9]", layer)) and is_text(op) and tier in ("must", "usual", "optional") and
               is_text(r.get("action")) and is_text(r.get("evidence")), f"requirements.{rid}: tier, layer, operator, action and evidence required")
        if rid in expected:
            want = expected[rid]
            expect(all(r.get(k) == want[k] for k in ("tier", "layer", "operator")), f"requirements.{rid}: catalog tier, layer or operator changed")
    must = {i for i, r in expected.items() if r["tier"] == "must"} | {i for i, r in registered.items() if r.get("tier") == "must"}
    expect(must <= registered.keys(), "requirements: missing mandatory catalog IDs: " + ", ".join(sorted(must - registered.keys())))
    layer_ids, built = set(), set()
    for layer in items(brief, "layers"):
        lid = layer.get("id")
        if not expect(isinstance(lid, str) and bool(re.fullmatch(r"L[0-9]", lid)) and lid not in layer_ids, "layers: invalid or duplicate layer"):
            continue
        layer_ids.add(lid)
        for s in items(layer, "steps"):
            rid = s.get("requirement")
            req = registered.get(rid) if is_text(rid) else None
            if expect(req is not None and req.get("layer") == lid and is_text(req.get("operator")) and s.get("operator") == req["operator"] and
                      is_text(s.get("action")) and is_text(s.get("evidence")), f"layers.{lid}: step must map to a registered requirement and named operator with action/evidence"):
                built.add(rid)
    expect(layer_ids == {f"L{i}" for i in range(10)}, "layers: expected L0..L9")
    expect(must <= built, "layers: mandatory requirements without construction steps: " + ", ".join(sorted(must - built)))
    assets = items(brief, "assets")
    expect(bool(assets), "assets: at least one source plan is required")
    for a in assets:
        related = a.get("requirements")
        expect(is_text(a.get("class")) and isinstance(a.get("route"), str) and a["route"] in ROUTES and is_text(a.get("provenance")) and
               isinstance(related, list) and bool(related) and all(is_text(r) and r in registered for r in related), "assets: class, route, provenance and linked requirement IDs required")
    p = obj("performance")
    wh = p.get("resolution_px")
    expect(is_text(p.get("gpu_tier")) and isinstance(wh, list) and len(wh) == 2 and all(type(x) is int and 64 <= x <= 16384 for x in wh)
           and num(p.get("target_fps"), 1, 1000) and num(p.get("vram_gib"), .125, 256), "performance: GPU tier, resolution, target FPS and VRAM required")
    refs = items(brief, "references")
    expect(bool(refs), "references: include measurable reference features")
    for r in refs:
        expect(is_text(r.get("source")) and isinstance(r.get("metric"), str) and r["metric"] in REFERENCE_METRICS and
               isinstance(r.get("region"), str) and r["region"] in ids and is_text(r.get("comparison")), "references: need source, known metric, shot ID, and testable comparison")
    return errors
