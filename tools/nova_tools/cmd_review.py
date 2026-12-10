"""nova review <project> [frames=120] [--strict] [--no-run] [key=value ...]: finds slow or ugly things in a game project.

Two passes, a few seconds plus the run time:
  1. a static scan of the project's TypeScript (src/**/*.ts) and nova.json: missing applyQuality / frame budget / upscaler, thousands of
     separate Meshes made in a loop, Math.random in game logic, objects created every frame, 4K without dynamic resolution, huge textures,
     missing tests / golden / replays;
  2. the project runs headless for `frames` frames (the same engine run `nova bench` and `nova run` do, with the ctl pipe open) and the review
     reads the run summary (frame time percentiles, per-pass GPU time, validation errors), `ctl perf.get`, the renderer's `accelStats`,
     `info` and settings, and a walk over the scene (separate Mesh counts, shadow casting lights, texture memory) and the log warnings.

Every finding has an id, a severity (error, warn, info), what, why it matters, the exact fix and a doc link. The human readable report goes to
stderr; the last line of stdout is the JSON summary. The exit code is always 0 unless `--strict` is given (then 3 when there is an error or a
warning); a project that cannot be run is reported as a finding. Extra key=value arguments go to the engine run (res=, mode=, upscaler=, ...).
See docs/howto/top-quality-and-performance.md.
"""
import json
import re
import struct
import time
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import RunningEngine, exe_path
from .cmd_look import cohort_files
from .visual_review import brief_findings, runtime_findings, shot_findings, terrain_source_findings

EXIT_REVIEW = 3
SEVERITY_ORDER = {"error": 0, "warn": 1, "info": 2}
DOC_PERF = "docs/howto/performance-and-vram.md"
DOC_TOP = "docs/howto/top-quality-and-performance.md"
DOC_MODES = "docs/howto/render-modes-and-denoisers.md"
DOC_UPSCALE = "docs/howto/upscaling-framegen-reflex.md"
DOC_GOLDEN = "docs/howto/screenshots-goldens-and-flip.md"
DOC_PLAY = "docs/howto/gameplay-recipes.md"
DOC_ASSETS = "docs/howto/assets-gltf-procedural-ai.md"

# What to do about the most expensive pass. Keys are pass names as `nova ctl graph` lists them.
PASS_ADVICE = {
    "gi": "global illumination probes: `renderer.gi.counts = [16, 8, 16]; renderer.gi.raysPerProbe = 32; renderer.gi.cascades = 2`, or `applyQuality(renderer, \"medium\", scene)`",
    "ao": "ambient occlusion: `renderer.ao.slices = 1; renderer.ao.steps = 6`, or `renderer.ao.enabled = false` if the look allows it",
    "resolve": "material shading: fewer lights (use `LightCloud` for many small ones), cheaper materials, lower render resolution (`quality=performance` upscaler, `renderer.frameBudget`)",
    "shadows": "shadow maps: smaller `sun.shadow.mapSize`, shorter `sun.shadow.distance`, fewer shadow casting lights",
    "visibility": "geometry: fewer, bigger draws (`InstancedMesh`), fewer triangles per object, or `VirtualMesh` for dense static geometry",
    "cull": "too many separate objects: merge them into `InstancedMesh`",
    "restir": "many emissive triangles or lights in hybrid mode: fewer emissive meshes, a smaller `LightCloud`",
    "hybrid": "ray traced lighting and denoising: `mode=raster` for this scene, or a lower render resolution",
    "ssr": "screen space reflections: `renderer.ssr.maxSteps = 24` or `renderer.ssr.enabled = false`",
    "post": "post effects: turn off depth of field and motion blur (`renderer.post.get(\"depth-of-field\")!.enabled = false`), they are the costly ones",
    "effects": "effects stack (fog, clouds, particles): lower `renderer.fog` quality, fewer particles",
    "upscale": "upscaler: pick `quality=performance` (renders fewer pixels) or `framegen=2x`",
    "taa": "temporal anti-aliasing at native resolution: `upscaler=dlss` or `fsr` with `quality=quality` renders fewer pixels",
    "forward": "transparent objects and custom materials: fewer overlapping transparent surfaces, `alphaTest` instead of blending",
    "ptaccum": "path tracing accumulation: `mode=hybrid` is cheaper",
}

BYTES_PER_TEXEL = {"rgba8": 4, "rgba16f": 8, "rgba32f": 16, "r8": 1}


class Finding:
    def __init__(self, id, severity, what, why, fix, doc, where=None):
        self.id, self.severity, self.what, self.why, self.fix, self.doc = id, severity, what, why, fix, doc
        self.where = where or []

    def as_dict(self):
        d = {"id": self.id, "severity": self.severity, "what": self.what, "why": self.why, "fix": self.fix, "doc": self.doc}
        if self.where:
            d["where"] = self.where
        return d


class Review:
    def __init__(self):
        self.findings = []
        self.metrics = {}

    def add(self, *args, **kwargs):
        self.findings.append(Finding(*args, **kwargs))


# ----------------------------------------------------------------------------------------------------------------------------------
# Static scan
# ----------------------------------------------------------------------------------------------------------------------------------

def blank_comments(text):
    """Replaces comments and the insides of string literals by spaces (line structure kept) so the regexes only see code."""
    out = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        two = text[i:i + 2]
        if two == "//":
            j = text.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i))
            i = j
        elif two == "/*":
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(re.sub(r"[^\n]", " ", text[i:j]))
            i = j
        elif c in "\"'`":
            j = i + 1
            while j < n and text[j] != c:
                j += 2 if text[j] == "\\" else 1
            j = min(j + 1, n)
            out.append(c + re.sub(r"[^\n]", " ", text[i + 1:j - 1]) + (c if j - 1 > i else ""))
            i = j
        else:
            out.append(c)
            i += 1
    return "".join(out)


def match_close(text, open_index, open_char="{", close_char="}"):
    depth = 0
    for i in range(open_index, len(text)):
        if text[i] == open_char:
            depth += 1
        elif text[i] == close_char:
            depth -= 1
            if depth == 0:
                return i
    return len(text) - 1


def line_of(text, index):
    return text.count("\n", 0, index) + 1


def project_sources(project):
    src = project / "src"
    files = sorted(src.rglob("*.ts")) if src.exists() else []
    return [f for f in files if ".nova" not in f.parts and not f.name.endswith(".d.ts")]


FRAME_CALLBACK = re.compile(r"\b(onFrame|onFixedUpdate|setAnimationLoop|onUpdate)\s*\(")
ALLOC_VECTORS = re.compile(r"\bnew\s+(Vector2|Vector3|Vector4|Matrix3|Matrix4|Quaternion|Euler|Box3|Sphere|Color)\s*\(")
ALLOC_GPU = re.compile(r"\bnew\s+(Mesh|SkinnedMesh|InstancedMesh|\w*Geometry|\w+Material|\w*Texture|DataTexture)\s*\(|\b(bakeTexture|createSkyTexture|createTexture|createBuffer)\s*\(")


def frame_bodies(code):
    """Yields (start index, body text) for the callback of every onFrame / onFixedUpdate / setAnimationLoop call."""
    for m in FRAME_CALLBACK.finditer(code):
        paren = m.end() - 1
        end = match_close(code, paren, "(", ")")
        arg = code[paren:end]
        brace = arg.find("{")
        if brace < 0:
            continue
        close = match_close(code, paren + brace)
        yield paren + brace, code[paren + brace:close + 1]


def constants(code):
    found = {}
    for m in re.finditer(r"\b(?:const|let)\s+([A-Za-z_]\w*)\s*(?::\s*number\s*)?=\s*(\d[\d_]*)\s*[;,\n]", code):
        found[m.group(1)] = int(m.group(2).replace("_", ""))
    return found


LOOP = re.compile(r"\bfor\s*\(\s*(?:let|const|var)\s+\w+\s*=\s*0\s*;\s*\w+\s*<=?\s*([A-Za-z_]\w*(?:\.\w+)?|\d[\d_]*)\s*;")


def loop_bodies(code, known):
    """Yields (bound, start index, body text) for `for (let i = 0; i < N; i++)` loops whose bound is a number or a known constant."""
    for m in LOOP.finditer(code):
        bound = m.group(1)
        value = int(bound.replace("_", "")) if bound[0].isdigit() else known.get(bound)
        if value is None:
            continue
        header_end = match_close(code, code.index("(", m.start()), "(", ")")
        rest = code[header_end + 1:].lstrip()
        offset = header_end + 1 + (len(code[header_end + 1:]) - len(rest))
        if rest.startswith("{"):
            close = match_close(code, offset)
            yield value, offset, code[offset:close + 1]
        else:
            nl = code.find(";", offset)
            yield value, offset, code[offset:nl + 1]


def image_size(path):
    """(width, height) of a PNG or JPEG file from its header, or None."""
    try:
        with open(path, "rb") as f:
            head = f.read(32)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                return struct.unpack(">II", head[16:24])
            if head[:2] == b"\xff\xd8":
                f.seek(2)
                while True:
                    marker = f.read(4)
                    if len(marker) < 4 or marker[0] != 0xFF:
                        return None
                    kind, length = marker[1], struct.unpack(">H", marker[2:4])[0]
                    if kind in (0xC0, 0xC1, 0xC2):
                        h, w = struct.unpack(">HH", f.read(5)[1:5])
                        return w, h
                    f.seek(length - 2, 1)
    except (OSError, struct.error):
        return None
    return None


def static_scan(project, review, config):
    sources = project_sources(project)
    texts = {f: f.read_text(encoding="utf-8", errors="replace") for f in sources}
    code = {f: blank_comments(t) for f, t in texts.items()}
    all_code = "\n".join(code.values())
    rel = lambda f: f.relative_to(project).as_posix()
    render = config.get("render", {}) if isinstance(config.get("render", {}), dict) else {}
    uses_renderer = bool(re.search(r"\bnew\s+Renderer\s*\(", all_code))
    two_d = "OrthographicCamera" in all_code and "PerspectiveCamera" not in all_code
    review.metrics["source_files"] = len(sources)
    review.metrics["two_d"] = two_d
    terrain_source_findings(review, [(rel(f), source) for f, source in code.items()])

    if uses_renderer and not two_d:
        has_quality = "applyQuality" in all_code
        has_budget = bool(re.search(r"\bframeBudget\b", all_code))
        if not has_quality:
            review.add("NR-Q001", "warn", "the project never calls applyQuality(renderer, ...)",
                       "applyQuality picks shadows, GI, AO, reflections, ray tracing and dynamic resolution for the graphics card the game runs on; "
                       "without it every machine gets the same settings (the engine default `high`), too heavy on weak GPUs and not `ultra` on strong ones",
                       "after the scene has its sun: `import { applyQuality } from \"nova\"; applyQuality(renderer, \"auto\", scene);` "
                       "and in nova.json `\"render\": { \"mode\": \"auto\", \"upscaler\": \"auto\", \"quality\": \"quality\" }`", DOC_TOP)
        if not has_quality and not has_budget:
            review.add("NR-Q002", "warn", "no frame budget: fixed render resolution",
                       "without `renderer.frameBudget` a heavy scene or a weaker GPU drops below 60 fps instead of trading resolution for speed",
                       "`renderer.frameBudget = 1000 / 60; renderer.minRenderScale = 0.67;` (applyQuality does both)", DOC_UPSCALE)
        if "upscaler" not in render:
            review.add("NR-Q003", "warn", "nova.json has no render.upscaler: the engine uses its own TAA at native resolution (ADR 0008)",
                       "DLSS (RTX) and FSR 3.1 (any GPU) look as good or better than native TAA and render about 55% fewer pixels at quality 'quality'",
                       "nova.json: `\"render\": { \"upscaler\": \"auto\", \"quality\": \"quality\" }` (auto: DLSS on RTX in a window, FSR elsewhere and headless)", DOC_UPSCALE)
        if render.get("mode") in (None, "raster") and "preset" not in render:
            review.add("NR-Q004", "info", "render mode is plain raster (nova.json has no render.mode)",
                       "on a DXR 1.1 GPU hybrid ray tracing gives ray traced GI, reflections and soft shadows at a similar cost",
                       "nova.json `\"render\": { \"mode\": \"auto\" }` together with applyQuality (hybrid on `high`/`ultra` with DXR, raster otherwise), "
                       "or `\"mode\": \"hybrid\"` to force it", DOC_MODES)
        off = []
        for pat, name in ((r"\bgi\s*\.\s*enabled\s*=\s*false", "renderer.gi (global illumination)"), (r"\bao\s*\.\s*enabled\s*=\s*false", "renderer.ao"),
                          (r"\brayTracedShadows\s*=\s*false", "renderer.rayTracedShadows"), (r"\brayTracedReflections\s*=\s*false", "renderer.rayTracedReflections"),
                          (r"\bantialiasing\s*=\s*[\"']none[\"']", "anti-aliasing")):
            if re.search(pat, all_code):
                off.append(name)
        for key in ("gi", "ao", "ssr"):
            if isinstance(render.get(key), dict) and render[key].get("enabled") is False:
                off.append(f"nova.json render.{key}")
        for key in ("rtShadows", "rtReflections", "rtGi"):
            if render.get(key) is False:
                off.append(f"nova.json render.{key}")
        if off:
            review.add("NR-Q020", "info", "quality features switched off on purpose or by accident: " + ", ".join(off),
                       "GI, AO, ray traced shadows and reflections are most of what makes the image look good", "remove the line if it was not intended; "
                       "otherwise ignore this finding", DOC_MODES)
        window = config.get("window", {}) if isinstance(config.get("window"), dict) else {}
        if int(window.get("width", 0) or 0) >= 3840 and not has_quality and not has_budget and render.get("upscaler") in (None, "taa", "off"):
            review.add("NR-X001", "warn", f"nova.json window is {window.get('width')} wide with fixed-resolution rendering",
                       "native 4K is 4x the pixels of 1080p; without an upscaler or frame budget no mid-range GPU holds 60 fps",
                       "`\"render\": { \"upscaler\": \"auto\", \"quality\": \"performance\" }` and `applyQuality(renderer, \"auto\", scene)`", DOC_UPSCALE)

    # Determinism: Math.random in game logic.
    hits = []
    for f, c in code.items():
        for m in re.finditer(r"\bMath\s*\.\s*random\s*\(", c):
            hits.append(f"{rel(f)}:{line_of(c, m.start())}")
    total_hits = len(hits)
    hits = list(dict.fromkeys(hits))
    if hits:
        # Presentation-only randomness (audio pitch, particles, UI) does not change the game state: a note, not a warning.
        cosmetic = all(re.search(r"audio|sound|sfx|fx|particle|effect|ui|view|render|camera|shake", h.split(":")[0], re.I) for h in hits)
        review.add("NR-D001", "info" if cosmetic else "warn", f"Math.random() is used {total_hits} time(s) in {len(hits)} place(s)" + (" (only in presentation code)" if cosmetic else ""),
                   "replays, `nova sim`, golden images and `state.hash` need the same numbers every run; the seeded `random` of nova gives them "
                   "(under seed=N the engine also replaces Math.random, but the sequence then depends on call order across modules)",
                   "`import { random } from \"nova\"; random.next()` (0..1), `random.range(a, b)`, `random.int(a, b)`", DOC_PLAY, where=hits[:8])

    # Per-frame allocations.
    vec_hits, gpu_hits, cape_hits = [], [], []
    for f, c in code.items():
        for start, body in frame_bodies(c):
            for m in ALLOC_VECTORS.finditer(body):
                vec_hits.append(f"{rel(f)}:{line_of(c, start + m.start())}")
            for m in ALLOC_GPU.finditer(body):
                gpu_hits.append(f"{rel(f)}:{line_of(c, start + m.start())}")
            for m in re.finditer(r"\bcreateCape\s*\(", body):
                cape_hits.append(f"{rel(f)}:{line_of(c, start + m.start())}")
    if cape_hits:
        review.add("NR-P030", "warn", "createCape is called inside a per-frame callback",
                   "constructing cloth allocates particles, constraints and a dynamic mesh; simulation and vertex uploads also scale with grid size",
                   "construct one cape per nearby character outside the frame callback; update the same cape and reduce rows/columns before adding crowds",
                   DOC_PERF, where=cape_hits)
    if gpu_hits:
        review.add("NR-A002", "error", f"{len(gpu_hits)} GPU object(s) (mesh, geometry, material or texture) created inside a per-frame callback",
                   "every frame allocates new GPU resources and BLAS/pipelines: memory climbs, the TLAS rebuilds, `NV-LEAK-0001` at exit",
                   "create them once at module level (or pool them) and only change `position`/`visible`/instance matrices per frame", DOC_PERF, where=gpu_hits[:8])
    if vec_hits:
        severity = "warn" if len(vec_hits) >= 4 else "info"
        review.add("NR-A001", severity, f"{len(vec_hits)} math object(s) (Vector3, Matrix4, Quaternion...) allocated inside per-frame callbacks",
                   "garbage collection pauses show up as frame time spikes (`frame_ms.max`) once there are many per frame",
                   "hoist scratch objects to module level and reuse them: `const tmp = new Vector3();` ... `tmp.set(x, y, z)`; most methods take a target argument", DOC_PERF, where=vec_hits[:8])

    # Many separate meshes made in loops.
    loops = []
    for f, c in code.items():
        known = constants(c)
        for bound, start, body in loop_bodies(c, known):
            if bound < 100:
                continue
            if re.search(r"\bnew\s+(Mesh|SkinnedMesh)\s*\(", body):
                loops.append((bound, f"{rel(f)}:{line_of(c, start)}", "mesh"))
            elif re.search(r"\bnew\s+(\w*Geometry|\w+Material)\s*\(", body):
                loops.append((bound, f"{rel(f)}:{line_of(c, start)}", "resource"))
    meshes = [x for x in loops if x[2] == "mesh"]
    if meshes:
        worst = max(b for b, _, _ in meshes)
        review.add("NR-M001", "error" if worst >= 2000 else "warn", f"a loop creates up to {worst} separate Mesh objects",
                   "each Mesh is its own draw and its own TLAS instance: thousands of them cost CPU every frame and ray tracing build time; "
                   "one InstancedMesh draws them all at once", "`const rocks = new InstancedMesh(geometry, material, N); rocks.setMatrixAt(i, matrix); "
                   "rocks.instanceMatrixNeedsUpdate = true; scene.add(rocks);` (after later changes call `rocks.addUpdateRange(i)` for the instances that moved)",
                   DOC_PERF, where=[w for _, w, _ in meshes][:8])
    resources = [x for x in loops if x[2] == "resource" and x not in meshes]
    if resources:
        review.add("NR-M002", "warn", f"a loop of up to {max(b for b, _, _ in resources)} iterations creates a geometry or material each time",
                   "every distinct geometry gets its own BLAS and every material its own record: thousands of copies waste memory and build time",
                   "create the geometry and material once before the loop and share them between the meshes", DOC_PERF, where=[w for _, w, _ in resources][:8])

    # Tests, golden, replays.
    tests = list((project / "tests").rglob("*.test.ts")) if (project / "tests").exists() else []
    replays = list((project / "replays").glob("*.json")) if (project / "replays").exists() else []
    if not tests:
        review.add("NR-T001", "info", "no tests (tests/*.test.ts)", "rules without a test regress silently while the AI iterates on the visuals",
                   "put the rules in a file that does not render and add `tests/game.test.ts` with `import { describe, it, expect } from \"nova/test\"`; run `nova test <project>`", DOC_GOLDEN)
    if "golden" not in config:
        review.add("NR-T002", "info", "nova.json has no golden image setting", "a golden image catches an accidentally broken or darkened picture (FLIP compare)",
                   "nova.json: `\"golden\": { \"frame\": 60, \"flip_max\": 0.03 }`, then `nova test <project> --golden --update-golden` once and look at golden/default.png", DOC_GOLDEN)
    if not replays:
        review.add("NR-T003", "info", "no input replays (replays/*.json)", "a replay with `checks` verifies a whole play-through deterministically",
                   "`nova run <project> record-input=replays/play.json seed=1`, play, then add `checks` assertions; replay with `input=replays/play.json`", DOC_GOLDEN)

    # Textures on disk.
    big, total = [], 0.0
    for p in sorted(project.rglob("*")):
        if p.suffix.lower() not in (".png", ".jpg", ".jpeg") or ".nova" in p.parts or "golden" in p.parts or "node_modules" in p.parts:
            continue
        size = image_size(p)
        if not size:
            continue
        mb = size[0] * size[1] * 4 * 1.33 / 1048576
        total += mb
        if max(size) >= 4096:
            big.append((p.relative_to(project).as_posix(), size, mb))
    review.metrics["texture_files_mb"] = round(total, 1)
    if (config.get("assets") or {}).get("compressTextures") is False:
        review.add("NR-X006", "warn", "nova.json assets.compressTextures is false", "textures stay uncompressed RGBA8 (4x the video memory and bandwidth of BC7)",
                   "remove the setting (default true: glTF and TextureLoader images of at least 256 px with sides divisible by 4 become BC7/BC5/BC4); "
                   "only keep it off if the game reads `texture.data` on the CPU", DOC_ASSETS)
    if big:
        review.add("NR-X002", "warn", f"{len(big)} texture file(s) of 4096 px or more (about {sum(b[2] for b in big):.0f} MB as RGBA8 with mips, about a quarter as BC7)",
                   "a 4096x4096 map is ~85 MB uncompressed (~21 MB BC7); ten of them exhaust an 8 GB card and slow every pass that samples them",
                   "load them with `TextureLoader`/`GLTFLoader` (BC7 by default, `assets.compressTextures`), downscale to 2048 (`nova cook <project> scale=0.5`) unless the object fills the screen, "
                   "share one texture between materials; textures made with `bakeTexture`/`DataTexture`: `compressTexture(tex)`", DOC_ASSETS,
                   where=[f"{n} {s[0]}x{s[1]}" for n, s, _ in big[:6]])


# ----------------------------------------------------------------------------------------------------------------------------------
# Run and read the data
# ----------------------------------------------------------------------------------------------------------------------------------

HOOK = ("(()=>{const r=globalThis.__novaRenderer;if(!r)return null;if(!r.__reviewHook){const o=r.render.bind(r);"
        "r.render=function(s,c){globalThis.__reviewScene=s;return o(s,c);};r.__reviewHook=true;}return true;})()")

GATHER = r"""(()=>{
const r=globalThis.__novaRenderer; if(!r) return null;
const out={mode:r.mode,upscaler:r.upscaler,quality:r.quality,renderScale:r.renderScale,frameBudget:r.frameBudget,minRenderScale:r.minRenderScale,
 width:r.width,height:r.height,renderWidth:r.renderWidth,renderHeight:r.renderHeight,gi:!!(r.gi&&r.gi.enabled),ao:!!(r.ao&&r.ao.enabled),
 ssr:!!(r.ssr&&r.ssr.enabled),rtShadows:r.rayTracedShadows,rtReflections:r.rayTracedReflections,fog:!!(r.fog&&r.fog.enabled),atmosphere:!!r.atmosphere?.enabled,
 autoExposure:r.autoExposure,exposure:r.toneMappingExposure,antialiasing:r.antialiasing,
 post:((r.post&&r.post.effects)||[]).filter(e=>e.enabled).map(e=>e.name),info:Object.assign({},r.info),vm:Object.assign({},r.videoMemory)};
const s=globalThis.__reviewScene; if(!s) return out;
const st={meshes:0,instanced:0,instances:0,untraced:0,castShadow:0,transparent:0,dir:0,point:0,spot:0,rect:0,cloud:0,otherLight:0,shadowDir:0,shadowLocal:0,
 hasEnvironment:!!s.environment,hasBackground:!!s.background,textures:0,textureMB:0,bigTextures:0,materials:0,biggest:[]};
const geo=new Map(), mats=new Set(), texs=new Set();
const visual=out.visual={badAlbedo:[],badLight:[],floating:[],clones:[],uniformPlanting:[],requirements:Object.create(null)};
const countedAnchors=new Set();
const label=(o)=>`${o.name||o.type||"object"} (#${o.id})`;
s.traverseVisible(o=>{
 if(o.rayOnly||o.isInstancedMesh&&o.count===0) return;
 if((o.isMesh&&o.geometry?.vertexCount>0)||o.isVirtualMesh||o.isLight||o.isLightCloud){
  for(let anchor=o;anchor&&anchor!==s&&!countedAnchors.has(anchor);anchor=anchor.parent){
   countedAnchors.add(anchor);
   for(const t of new Set(anchor.tags)) if(typeof t==="string"&&t.startsWith("look:")&&t.length<=72){
    const k=t.slice(5); if(/^[a-z][a-z0-9-]*$/.test(k)) visual.requirements[k]=(visual.requirements[k]||0)+1;
   }
  }
 }
 if(o.isMesh&&!o.rayOnly){
  if(o.isInstancedMesh){
   st.instanced++;st.instances+=o.count;if(o.traced===false)st.untraced++;
   const ecology=o.tags?.includes("look:clustered-vegetation")||o.parent?.tags?.includes("look:clustered-vegetation");
   if(ecology&&o.count>=24){
    const samples=Math.min(o.count,512), n=new Map(), xy=[];
    for(let j=0;j<samples;j++){
     const i=16*Math.floor(j*o.count/samples), m=o.instanceMatrix;
     const orient=[0,1,2,4,5,6,8,9,10].map(k=>Math.round(m[i+k]*1000)).join(",");
     n.set(orient,(n.get(orient)||0)+1); xy.push([m[i+12],m[i+14]]);
    }
    if(Math.max(...n.values())>=0.9*samples&&visual.clones.length<12)
     visual.clones.push(`${label(o)} identical orientation/scale in ${Math.max(...n.values())}/${samples} samples`);
    if(samples>=48){
     const x=xy.map(v=>v[0]), z=xy.map(v=>v[1]), lx=Math.min(...x), hx=Math.max(...x), lz=Math.min(...z), hz=Math.max(...z);
     if(hx-lx>3&&hz-lz>3){
      const bins=[0,0,0,0];
      for(const [px,pz] of xy) bins[Number(px>0.5*(lx+hx))+2*Number(pz>0.5*(lz+hz))]++;
      if(Math.max(...bins.map(v=>Math.abs(v-samples/4)))<=0.8*Math.sqrt(samples)&&visual.uniformPlanting.length<12)
       visual.uniformPlanting.push(`${label(o)} equal-area quadrant counts ${bins.join(",")} (${samples} samples)`);
     }
    }
   }
  }
  else{st.meshes++;geo.set(o.geometry,(geo.get(o.geometry)||0)+1);}
  if(o.castShadow)st.castShadow++;
  const m=o.material; if(m){mats.add(m); if(m.transparent)st.transparent++;
   for(const k in m){const t=m[k]; if(t&&t.isTexture)texs.add(t);}}
  const contact=o.groundContact;
  if(!o.isInstancedMesh&&contact&&Number.isFinite(contact.groundY)&&o.geometry?.vertexCount>0&&visual.floating.length<12){
   const gap=o.getWorldBounds().min.y-contact.groundY-(contact.offset||0);
   if(gap>0.06) visual.floating.push(`${label(o)} lower world bound ${gap.toFixed(3)} m above declared contact`);
  }
 }
 if(o.isLight){
  if((!Number.isFinite(o.intensity)||o.intensity<0||(o.isRectAreaLight&&!(Number.isFinite(o.width)&&Number.isFinite(o.height)&&o.width>0&&o.height>0)))&&visual.badLight.length<12)
   visual.badLight.push(`${label(o)} intensity=${o.intensity}`);
  if(o.isDirectionalLight){st.dir++;if(o.castShadow)st.shadowDir++;}
  else if(o.isPointLight){st.point++;if(o.castShadow)st.shadowLocal++;}
  else if(o.isSpotLight){st.spot++;if(o.castShadow)st.shadowLocal++;}
  else if(o.isRectAreaLight)st.rect++;
  else st.otherLight++;
 }
 if(o.isLightCloud)st.cloud+=o.count||1;
});
st.materials=mats.size;
for(const m of mats){
 const c=m.isOpenPBRMaterial?m.baseColor:m.isMeshStandardMaterial?m.color:null;
 if(c){
  const w=m.isOpenPBRMaterial?m.baseWeight:1;
  if((!Number.isFinite(w)||w<0||w>1||[c.r,c.g,c.b].some(v=>!Number.isFinite(v)||v<0||v>1))&&visual.badAlbedo.length<12)
   visual.badAlbedo.push(`${label(m)} rgb=${c.r},${c.g},${c.b} weight=${w}`);
 }
}
const bpt={rgba8:4,rgba16f:8,rgba32f:16,r8:1,bc7:1,bc5:1,bc4:0.5};
for(const t of texs){const mb=t.width*t.height*(bpt[t.format]||4)*1.33/1048576; st.textures++; st.textureMB+=mb; if(Math.max(t.width,t.height)>=4096)st.bigTextures++; st.biggest.push([t.name||t.source||"texture",t.width,t.height,Math.round(mb)]);}
st.biggest.sort((a,b)=>b[3]-a[3]); st.biggest=st.biggest.slice(0,4); st.textureMB=Math.round(st.textureMB);
let top=[0,0,0]; for(const [g,n] of geo){if(n>top[0])top=[n,g.attributes&&g.attributes.position?g.attributes.position.count:0,0];}
st.maxSharedGeometry=top[0]; st.maxSharedVertices=top[1]; st.distinctGeometries=geo.size;
out.scene=st; return out;})()"""


def poll_frame(ctl, target, deadline):
    while time.time() < deadline:
        try:
            if ctl.call("time.get").get("frame", 0) >= target:
                return True
        except Exception:
            return False
        time.sleep(0.05)
    return False


def parse_log(path):
    """Distinct warnings and errors of the run's JSONL log: [(level, code, message, count)]."""
    seen = {}
    try:
        for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            level = rec.get("lvl")
            if level not in ("warn", "error"):
                continue
            key = (level, rec.get("code", ""), str(rec.get("msg", ""))[:160])
            seen[key] = seen.get(key, 0) + 1
    except OSError:
        pass
    return [(k[0], k[1], k[2], n) for k, n in sorted(seen.items())]


# Streamline's own notices that the engine's acceptance suite allows (docs/decisions/0008-p5-upscaling.md item 11).
IGNORED_LOG = ("Seems like some DX/VK APIs", "Invalid backbuffer resource extent", "unsupported alignment", "already created",
               "Streamline is off")   # the last one: upscaler=dlss asked for in nova.json, but this run is headless (no swap chain, no DLSS)


def dynamic_review(project, review, config, frames, passthrough):
    if not exe_path(REPO).exists():
        review.add("NR-E001", "info", "engine not built: only the static scan ran", "the headless run needs build/dev/bin/nova.exe",
                   "`nova build`, then run `nova review` again", DOC_TOP)
        return False
    log(f"review: running {project.name} headless for {frames} frames (ctl open) ...")
    try:
        engine = RunningEngine(project, ["headless=1", "hot=0", "seed=1", *passthrough])
    except Exception as exc:
        review.add("NR-E002", "error", f"the project did not start: {exc}", "nothing can be measured", "run `nova run <project> headless=1 frames=60` and read the error", DOC_TOP)
        return False
    state, samples, extra = None, [], {}
    try:
        ctl = engine.ctl
        deadline = time.time() + 120
        ctl.call("eval", {"code": HOOK})
        reached = poll_frame(ctl, frames, deadline)
        if not reached:
            review.add("NR-E003", "warn", f"the project did not reach frame {frames} within 120 s",
                       "the game is far too slow headless, or it blocks (a loop that never returns, a promise that never resolves)",
                       "run `nova bench <project> frames=60` and look at game_ms / passes_gpu_ms", DOC_PERF)
        state = ctl.call("eval", {"code": GATHER})
        for _ in range(10):   # a few consecutive frames: is the TLAS rebuilt over and over?
            try:
                samples.append(ctl.call("eval", {"code": "(()=>{const r=globalThis.__novaRenderer;return r?r.accelStats:null})()"}))
            except Exception:
                break
        try:
            extra["perf"] = ctl.call("perf.get")
        except Exception:
            pass
    except Exception as exc:
        review.add("NR-E004", "warn", f"the control connection failed during the review: {exc}", "the dynamic data is incomplete", "run again", DOC_TOP)
    code, result = engine.finish()
    if not result:
        review.add("NR-E005", "error", f"the run produced no summary (exit {code})", "the engine crashed or was killed",
                   "run `nova run <project> headless=1 frames=60` and read stderr", DOC_TOP)
        return False
    analyse(project, review, config, result, state, samples, extra, frames)
    return True


def analyse(project, review, config, result, state, samples, extra, frames):
    perf = result.get("perf", {})
    passes = sorted(((p["name"], p["gpu_ms"]) for p in perf.get("passes", [])), key=lambda x: -x[1])
    budget = float((config.get("bench") or {}).get("gpu_ms_p95", 16.6) or 16.6)
    gpu_objects = (extra.get("perf") or {}).get("gpu_objects")
    review.metrics.update({
        "gpu_objects": gpu_objects, "frames": result.get("frames"), "adapter": result.get("adapter"), "game_ms_p50": perf.get("game_ms_p50"), "cpu_ms_p50": perf.get("cpu_ms_p50"),
        "gpu_ms_p50": perf.get("gpu_ms_p50"), "gpu_ms_p95": perf.get("gpu_ms_p95"), "frame_ms_max": perf.get("frame_ms_max"), "vram_mb": perf.get("vram_mb"),
        "budget_ms": budget, "top_passes": [[n, round(v, 3)] for n, v in passes[:5]],
    })
    gpu50, gpu95, game50, cpu50 = (perf.get(k, 0) or 0 for k in ("gpu_ms_p50", "gpu_ms_p95", "game_ms_p50", "cpu_ms_p50"))

    # Errors that are never fine.
    validation = result.get("validation") or {}
    if validation.get("errors"):
        review.add("NR-V010", "error", f"{validation['errors']} GPU validation error(s) in the run", "the debug layer found API misuse: it can become a device removal or black output on other drivers",
                   "run with `validation=1` and read the first message in `.nova/logs/latest.jsonl` (docs/howto/gpu-device-removed-and-validation.md)", "docs/howto/gpu-device-removed-and-validation.md")
    script = result.get("script") or {}
    if script.get("faulted"):
        review.add("NR-V011", "error", "a script callback threw and the script was paused (script.faulted)", "the game stopped updating after the first exception",
                   "`nova ctl log.tail level=error` shows `NV-SCRIPT-0003` with file:line; fix it (docs/errors.md)", "docs/errors.md")
    logs = [x for x in parse_log(result.get("log", "")) if not any(s in x[2] for s in IGNORED_LOG)]
    if logs:
        review.add("NR-V012", "warn" if all(l[0] == "warn" for l in logs) else "error", f"{len(logs)} distinct warning/error message(s) in the log",
                   "the engine reports misuse and fallbacks as warnings with codes; each one has a fix in docs/errors.md",
                   "look the `NV-...` code up in docs/errors.md", "docs/errors.md", where=[f"{c or lvl}: {m} (x{n})" for lvl, c, m, n in logs[:8]])

    # Frame time and the dominant pass.
    if gpu50 > budget or gpu95 > budget:
        name, value = passes[0] if passes else ("?", 0)
        share = value / gpu50 * 100 if gpu50 else 0
        advice = PASS_ADVICE.get(name, "see `nova ctl graph` for the pass list")
        severity = "error" if gpu50 > budget else "warn"
        headless_dlss = (config.get("render") or {}).get("upscaler") in ("auto", "dlss") and (state or {}).get("upscaler") in ("taa", "fsr")
        if headless_dlss and severity == "error":
            severity = "warn"   # this run had no DLSS (headless); the window may well be fast enough
        note = " (headless run, no DLSS: confirm with `nova bench <project> windowed=1`)" if headless_dlss else ""
        review.add("NR-P001", severity, f"GPU frame time p50 {gpu50:.1f} ms / p95 {gpu95:.1f} ms is over the {budget:.1f} ms budget{note}; the `{name}` pass takes {value:.2f} ms ({share:.0f}%)",
                   "over 16.6 ms the game runs below 60 fps (headless numbers have no DLSS; a window with DLSS is faster, a weaker GPU slower)",
                   f"reduce the `{name}` pass: {advice}. Second and third: " + ", ".join(f"{n} {v:.2f} ms" for n, v in passes[1:3]), DOC_PERF)
    if game50 > 4.0:
        review.add("NR-P002", "warn", f"game thread p50 {game50:.1f} ms per frame (script, physics, command recording)", "it eats the 16.6 ms budget before the GPU starts; CPU and GPU work in parallel but the frame is the larger of the two",
                   "profile with `nova bench <project>` (game_ms), cut per-frame allocations (NR-A001), fewer awake physics bodies, fewer separate Meshes", DOC_PERF)
    if cpu50 > max(6.0, gpu50 * 1.8):
        review.add("NR-P003", "warn", f"render thread CPU p50 {cpu50:.1f} ms is far above the GPU time {gpu50:.1f} ms", "the CPU side of rendering (instance packing, TLAS updates, draw recording) is the bottleneck",
                   "`nova ctl eval code=\"__novaRenderer.accelStats\"` (a TLAS `build` every frame is the usual cause: mark churny sets `traced = false`) and merge separate meshes into InstancedMesh", DOC_PERF)
    if (perf.get("frame_ms_max") or 0) > 250 and frames >= 100:
        review.add("NR-P004", "info", f"the longest frame took {perf['frame_ms_max']:.0f} ms", "a hitch: shader compilation on the first frame, a big asset load or a GC pause; players see it as a freeze",
                   "load assets before the first frame and keep the loop allocation free; `nova bench` after warm-up shows whether it repeats", DOC_PERF)

    if not state:
        return   # no renderer in this project
    st = state.get("scene") or {}
    review.metrics["renderer"] = {k: state[k] for k in ("mode", "upscaler", "quality", "renderScale", "width", "height", "gi", "ao", "ssr", "rtShadows", "atmosphere") if k in state}
    two_d = review.metrics.get("two_d")
    # Instance churn.
    builds = sum(1 for s in samples if s and s.get("tlas") == "build")
    if samples and builds >= max(4, int(len(samples) * 0.6)):
        review.add("NR-P010", "warn", f"the ray tracing acceleration structure (TLAS) was rebuilt in {builds} of {len(samples)} consecutive frames",
                   "a full rebuild every frame (instances appear/disappear or the layout changes) costs milliseconds of GPU and CPU; typical for foliage, particles-as-meshes, spawn-heavy games",
                   "mark the churning sets `mesh.traced = false` (still drawn and shadow-mapped, not ray traced): `for (const m of foliage) m.traced = false;` "
                   "or keep the instance count constant and hide with scale 0", DOC_PERF)
    # Many separate meshes.
    n_meshes = st.get("meshes", 0)
    shared = st.get("maxSharedGeometry", 0)
    if n_meshes >= 2000 or shared >= 300:
        review.add("NR-M010", "error" if n_meshes >= 2000 else "warn", f"{n_meshes} separate Mesh objects in the scene ({shared} share one geometry)",
                   "each is a draw, an instance record and a TLAS instance; above ~1000 the CPU packing and ray tracing build dominate the frame",
                   "`const m = new InstancedMesh(geometry, material, count); m.setMatrixAt(i, matrix); m.instanceMatrixNeedsUpdate = true;` for the objects that share a geometry", DOC_PERF)
    if st.get("instances", 0) >= 20000 and st.get("untraced", 0) < st.get("instanced", 0) and state.get("mode") in ("hybrid", "pt"):
        review.add("NR-P011", "info", f"{st['instances']} instances in InstancedMesh objects are all ray traced", "static sets are fine, but if their count or matrices change often the TLAS is rebuilt (see NR-P010)",
                   "if they change: `mesh.traced = false`", DOC_PERF)
    # Lights.
    local_shadow = st.get("shadowLocal", 0)
    if local_shadow > 4:
        review.add("NR-L001", "warn", f"{local_shadow} point/spot lights cast shadows", "every shadow casting local light costs a shadow pass or a ray per pixel (ray traced shadows are sampled, at most 4 rays per pixel however many lights; without ray tracing local lights have no shadows)",
                   "`light.castShadow = false` on all but the 2-4 that matter; many small lights: `LightCloud`", DOC_PERF)
    if st.get("dir", 0) + st.get("point", 0) + st.get("spot", 0) + st.get("rect", 0) > 64:
        review.add("NR-L002", "warn", f"{st['dir'] + st['point'] + st['spot'] + st['rect']} individual lights", "each light is evaluated per pixel in the raster lighting; hundreds slow `resolve` badly",
                   "`new LightCloud(count, { range, radius })` handles 100 000 small lights in hybrid mode", DOC_MODES)
    if st.get("shadowDir", 0) > 1:
        review.add("NR-L003", "info", f"{st['shadowDir']} directional lights cast shadows", "each adds cascades; one sun is enough", "`castShadow = false` on the extra directional lights", DOC_PERF)
    # Ugly: no light/sky, no shadows, features off.
    if st and not two_d:
        runtime_findings(review, state.get("visual", {}), state.get("autoExposure"), review.metrics.get("brief"))
        lights = st.get("dir", 0) + st.get("point", 0) + st.get("spot", 0) + st.get("rect", 0) + st.get("cloud", 0) + st.get("otherLight", 0)
        if not st.get("hasEnvironment") and not state.get("atmosphere") and lights == 0 and st.get("meshes", 0) + st.get("instanced", 0) > 0:
            review.add("NR-V001", "error", "the scene has no light, no sky and no environment", "everything renders black",
                       "`renderer.atmosphere = new Atmosphere()` plus a `DirectionalLight` with `atmosphere.sun = sun` (see templates/3d/src/main.ts)", DOC_TOP)
        elif not st.get("hasEnvironment") and not state.get("atmosphere"):
            review.add("NR-V002", "warn", "no sky and no environment map: lights are the only illumination and the background is black",
                       "no image based lighting means flat, dark materials and no reflections: the quickest way to an ugly picture",
                       "`const atmosphere = new Atmosphere(); atmosphere.setSunElevation(30, 40); renderer.atmosphere = atmosphere; atmosphere.sun = sun;` or `scene.environment = createSkyTexture(); scene.backgroundEnvironment = true;`", DOC_TOP)
        if st.get("castShadow", 0) > 0 and st.get("shadowDir", 0) + st.get("shadowLocal", 0) == 0:
            review.add("NR-V003", "warn", "meshes have castShadow = true but no light casts shadows", "no shadows at all: objects look pasted onto the ground",
                       "`sun.castShadow = true;` on the DirectionalLight (and `receiveShadow = true` on the ground)", DOC_TOP)
        elif st.get("meshes", 0) + st.get("instanced", 0) > 0 and st.get("castShadow", 0) == 0:
            review.add("NR-V004", "warn", "no mesh has castShadow = true", "no shadows at all: objects look pasted onto the ground", "`mesh.castShadow = true` on objects, `receiveShadow = true` on the ground", DOC_TOP)
        for key, name, fix in (("gi", "global illumination", "renderer.gi.enabled = true"), ("ao", "ambient occlusion", "renderer.ao.enabled = true")):
            if not state.get(key):
                review.add(f"NR-V02{'0' if key == 'gi' else '1'}", "info", f"{name} is off in the running game", "it is most of the soft, grounded look of a modern renderer", fix + " (applyQuality enables it except on `low`)", DOC_MODES)
        wants_upscaler = (config.get("render") or {}).get("upscaler") in ("auto", "dlss", "fsr")   # headless cannot run DLSS: the fallback is expected
        if state.get("upscaler") in ("taa", "off") and not wants_upscaler and state.get("width", 0) >= 2560 and state.get("renderScale", 1) >= 0.99:
            review.add("NR-X003", "warn", f"output {state['width']}x{state['height']} is rendered at full resolution with `{state['upscaler']}`", "4K+ at native resolution costs 4x a 1080p frame",
                       "`\"render\": { \"upscaler\": \"auto\", \"quality\": \"quality\" }` in nova.json, or `renderer.frameBudget = 1000 / 60`", DOC_UPSCALE)
        if not state.get("frameBudget") and state.get("width", 0) >= 2560 and gpu50 > 8:
            review.add("NR-X004", "info", "no frame budget at a high output resolution", "dynamic resolution keeps 60 fps when the scene gets heavier", "`renderer.frameBudget = 1000 / 60` (or applyQuality)", DOC_UPSCALE)
    # Memory.
    vm = state.get("vm") or {}
    if vm.get("budgetMB") and vm.get("usageMB", 0) > 0.8 * vm["budgetMB"]:
        review.add("NR-M020", "warn", f"video memory {vm['usageMB']:.0f} MB of a {vm['budgetMB']:.0f} MB budget" + (" (resolution was lowered to fit)" if vm.get("degraded") else ""),
                   "when it runs out the renderer lowers the resolution, and the driver pages textures through system memory", "fewer/smaller textures (NR-X002), share geometry and materials, `renderer.vramBudget` for a lower target", DOC_PERF)
    if st.get("bigTextures", 0) or st.get("textureMB", 0) > 1500:
        biggest = ", ".join(f"{n} {w}x{h} ({mb} MB)" for n, w, h, mb in st.get("biggest", []))
        hint = "make sure `assets.compressTextures` is not false (BC7 is 4x smaller; `compressTexture(tex)` for baked textures), "
        review.add("NR-X005", "warn", f"textures in the scene use about {st.get('textureMB', 0)} MB (largest: {biggest})", "textures still in RGBA8 or very large ones: a 4096x4096 map is ~85 MB uncompressed (~21 MB BC7) and every sampling pass reads it",
                   hint + "downscale to 2048, share textures between materials, use r8 for masks/roughness", DOC_ASSETS)


# ----------------------------------------------------------------------------------------------------------------------------------

def main(args):
    rest = list(args.rest)
    strict = "--strict" in rest
    no_run = "--no-run" in rest
    rest = [a for a in rest if a not in ("--strict", "--no-run")]
    if not rest or "=" in rest[0] or rest[0].startswith("-"):
        log("usage: nova review <project> [frames=120] [--strict] [--no-run] [key=value ...]")
        return summary("review", "usage-error", EXIT_USAGE)
    project = Path(rest.pop(0)).resolve()
    if not (project / "nova.json").exists():
        log(f"{project} has no nova.json")
        return summary("review", "usage-error", EXIT_USAGE, message="no nova.json")
    frames, passthrough, shots, cohort = 120, [], None, None
    it = iter(rest)
    for a in it:
        if a.startswith("frames="):
            try:
                frames = int(a.split("=", 1)[1])
                if frames < 1:
                    raise ValueError
            except ValueError:
                return summary("review", "usage-error", EXIT_USAGE, message="frames must be a positive integer")
        elif a == "--shots":
            path = next(it, "")
            if not path or path.startswith("--"):
                return summary("review", "usage-error", EXIT_USAGE, message="--shots requires a manifest path")
            shots = Path(path).resolve()
        elif a == "--cohort":
            cohort = next(it, "")
            if cohort not in cohort_files():
                return summary("review", "usage-error", EXIT_USAGE, message=f"available cohorts: {', '.join(cohort_files())}")
        elif a.startswith("--"):
            return summary("review", "usage-error", EXIT_USAGE, message=f"unknown option {a}")
        else:
            passthrough.append(a)
    if cohort and not shots:
        return summary("review", "usage-error", EXIT_USAGE, message="--cohort requires --shots")
    try:
        config = json.loads((project / "nova.json").read_text(encoding="utf-8"))
    except ValueError as exc:
        log(f"nova.json is not valid JSON: {exc}")
        return summary("review", "error", EXIT_ERROR, message=str(exc))
    t0 = time.time()
    review = Review()
    static_scan(project, review, config)
    review.metrics["brief"] = brief_findings(project, review)
    if shots:
        try:
            shot_findings(project, shots, review, cohort)
        except (OSError, ValueError, ImportError) as exc:
            return summary("review", "shot-evidence-error", EXIT_ERROR, message=str(exc))
    ran = False if no_run else dynamic_review(project, review, config, frames, passthrough)
    review.findings.sort(key=lambda f: (SEVERITY_ORDER[f.severity], f.id))
    counts = {s: sum(1 for f in review.findings if f.severity == s) for s in SEVERITY_ORDER}
    for f in review.findings:
        log(f"[{f.severity.upper()}] {f.id}: {f.what}")
        log(f"    why:  {f.why}")
        log(f"    fix:  {f.fix}")
        for w in f.where[:6]:
            log(f"    at:   {w}")
        log(f"    docs: {f.doc}")
    m = review.metrics
    if ran and m.get("gpu_ms_p50") is not None:
        log(f"review: gpu p50 {m['gpu_ms_p50']:.2f} ms / p95 {m['gpu_ms_p95']:.2f} ms, game {m['game_ms_p50']:.2f} ms, render thread {m['cpu_ms_p50']:.2f} ms, "
            f"vram {m['vram_mb']} MB; top passes " + ", ".join(f"{n} {v}" for n, v in m["top_passes"][:3]))
    log(f"review: {counts['error']} error(s), {counts['warn']} warning(s), {counts['info']} note(s) in {time.time() - t0:.1f} s ({DOC_TOP})")
    failed = strict and (counts["error"] or counts["warn"])
    return summary("review", "findings" if failed else "ok", EXIT_REVIEW if failed else 0, project=project.name, ran=ran, counts=counts,
                   findings=[f.as_dict() for f in review.findings], metrics=review.metrics)
