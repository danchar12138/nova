// Quality suite Q-VT (docs/roadmap-quality.md, Q9; ADR 0032): 200 PBR materials of 4096 x 4096 texels (colour, normal, ORM: 600 virtual textures) on the
// walls and the floor of a long corridor, drawn from virtual textures (default) or from ordinary resident BC7 textures (`res`, the full resolution reference).
// All pixels are procedural: 16 material sets are baked (`.nova/vt/`, about 1.4 GB, first run only) and the 200 materials reuse them, each material with
// its own copy of the three textures (own page table entries and pool pages) and its own uv scale/offset in the geometry.
//   near   a wall at arm's length (texel density 2 texels per pixel: mip 1)
//   close  a wall at 0.35 m (about one texel per pixel: mip 0)
//   far    the whole corridor in perspective (every mip level, grazing walls)
//   floor  the floor at a grazing angle (anisotropic filtering)
//   fly    a flight along the corridor (flag vN m/s, default 14; stops at frame `stopN`, default 600), prints a line `VTSTAT {...}` per frame with `log`
// Flags (`view=near-res`): `res` resident BC7/BC5 textures, `raw` resident uncompressed textures, `mN` materials (default 200), `sN` sets (default 16), `tN` texture size (default 4096), `vN` flight speed
// in m/s, `stopN` frame where the flight stops, `log` per frame statistics, `poolN` pool size in MB, `cpu` CPU page loads (no DirectStorage), `lN` page loads started per frame (default 48).
import { BufferAttribute, Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualTextureSet, VirtualTextureSystem, createSkyTexture, renderConfig, residentMaterial } from "nova";
import type { Texture, VirtualTexture } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["near", "close", "far", "floor", "fly"].includes(viewName!) ? viewName! : "near";
let resident = false, raw = false, linear = false, showNormal = false, noNormal = false, noOrm = false, aniso = 16, materialsCount = 200, setCount = 16, size = 4096, speed = view === "fly" ? 14 : 0, stopFrame = 600, log = false;
for (const f of flags) {
    if (f === "res") resident = true;
    else if (f === "raw") { resident = true; raw = true; }
    else if (f === "lin") linear = true;
    else if (f === "nn") noNormal = true;
    else if (f === "shown") showNormal = true;
    else if (f === "no") noOrm = true;
    else if (/^a\d+$/.test(f)) aniso = Number(f.slice(1));
    else if (/^va\d+$/.test(f)) renderer.virtualTextures.settings.anisotropy = Number(f.slice(2));
    else if (f === "log") log = true;
    else if (/^l\d+$/.test(f)) { const n = Number(f.slice(1)); const st = renderer.virtualTextures.settings; st.maxLoadsPerFrame = n; st.maxPending = n * 4; st.maxUploadsPerFrame = n * 2; }
    else if (/^b\d+$/.test(f)) renderer.virtualTextures.settings.lodBias = Number(f.slice(1)) / 100;
    else if (f === "cpu") renderer.virtualTextures.settings.backend = "cpu";
    else if (/^m\d+$/.test(f)) materialsCount = Number(f.slice(1));
    else if (/^s\d+$/.test(f)) setCount = Number(f.slice(1));
    else if (/^t\d+$/.test(f)) size = Number(f.slice(1));
    else if (/^v\d+$/.test(f)) speed = Number(f.slice(1));
    else if (/^stop\d+$/.test(f)) stopFrame = Number(f.slice(4));
    else if (/^pool\d+$/.test(f)) renderer.virtualTextures.settings.poolMB = Number(f.slice(4));
}

const KINDS = ["stone", "brick", "wood", "metal", "moss", "sand", "tile", "lava", "snow"];
const sourceOf = (i: number) => ({ kind: KINDS[i % KINDS.length]!, seed: 11 + i, width: size, height: size });
type Maps = { map: Texture; normalMap: Texture; ormMap: Texture };
let maps: Maps[] = [];
let set: VirtualTextureSet | null = null;
if (resident) {
    maps = Array.from({ length: setCount }, (_, i) => residentMaterial(sourceOf(i).kind, sourceOf(i).seed, size, size, { compress: !raw }));
} else {
    set = VirtualTextureSet.bake(`.nova/vt/qvt-${setCount}-${size}.nvt`, Array.from({ length: setCount }, (_, i) => sourceOf(i)), { quality: 1 });
}

function materialOf(k: number): MeshStandardMaterial {
    const i = k % setCount;
    let m: Maps;
    if (set) {
        const base = set.material(i);
        m = { map: (base.map as VirtualTexture).clone(), normalMap: (base.normalMap as VirtualTexture).clone(), ormMap: (base.ormMap as VirtualTexture).clone() };
    } else {
        m = maps[i]!;
        m.map.anisotropy = m.normalMap.anisotropy = m.ormMap.anisotropy = aniso;
    }
    if (linear) m.map.colorSpace = "linear";
    if (showNormal) {
        const t = new Color(0xffffff);
        return new MeshStandardMaterial({ color: t, map: m.normalMap, roughness: 1, metalness: 0 });
    }
    const tint = new Color().setHSL(((k * 37) % 100) / 100, 0.18, 0.92);
    return new MeshStandardMaterial({ color: tint, map: m.map, normalMap: noNormal ? null : m.normalMap, roughnessMap: noOrm ? null : m.ormMap, metalnessMap: noOrm ? null : m.ormMap, aoMap: noOrm ? null : m.ormMap, roughness: noOrm ? 0.6 : 1, metalness: noOrm ? 0.5 : 1 });
}

/** A w x h plane whose uv are scaled and offset (the textures are shared and cannot carry the transform per material). */
function panel(w: number, h: number, material: MeshStandardMaterial, k: number, tiles: number): Mesh {
    const g = new PlaneGeometry(w, h);
    const uv = g.getAttribute("uv") as BufferAttribute;
    const ox = ((k * 53) % 97) / 97, oy = ((k * 29) % 89) / 89;
    for (let i = 0; i < uv.count; i++) {
        uv.array[i * 2] = uv.array[i * 2]! * tiles * (w / 2.4) + ox;
        uv.array[i * 2 + 1] = uv.array[i * 2 + 1]! * tiles * (h / 3) + oy;
    }
    const mesh = new Mesh(g, material);
    scene.add(mesh);
    return mesh;
}

const SPACING = 2.4;
const perSide = Math.ceil(materialsCount / 2);
const mats: MeshStandardMaterial[] = [];
let k = 0;
for (let side = 0; side < 2 && k < materialsCount; side++) {
    for (let j = 0; j < perSide && k < materialsCount; j++, k++) {
        mats.push(materialOf(k));
        const wall = panel(SPACING, 3, mats[k]!, k, 1.4);
        wall.position.set(side === 0 ? -1.5 : 1.5, 1.5, -(j + 0.5) * SPACING);
        wall.rotation.y = side === 0 ? Math.PI / 2 : -Math.PI / 2;
    }
}
// The floor reuses the materials of every other wall panel.
for (let j = 0; j < perSide; j++) {
    const floor = panel(3, SPACING, mats[(j * 2) % mats.length]!, j, 1.0);
    floor.position.set(0, 0, -(j + 0.5) * SPACING);
    floor.rotation.x = -Math.PI / 2;
}

scene.environment = createSkyTexture({ sunDirection: [0.35, 0.8, 0.5] });
scene.backgroundEnvironment = true;
const sun = new DirectionalLight(0xfff0dd, 3);
sun.position.set(0.35 * 40, 0.8 * 40, 0.5 * 40);
sun.lookAt(0, 0, 0);
scene.add(sun);

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.05, 200);
const place = (px: number, py: number, pz: number, tx: number, ty: number, tz: number): void => {
    camera.position.set(px, py, pz);
    camera.lookAt(tx, ty, tz);
};
if (view === "near") place(-0.2, 1.4, -12, -1.5, 1.4, -13.4);
else if (view === "close") place(-1.15, 1.2, -12, -1.5, 1.2, -12.9);
else if (view === "far") place(0.3, 1.5, -0.5, -0.2, 1.4, -60);
else if (view === "floor") place(0.4, 0.6, -0.5, -0.1, 0.0, -30);
else place(0, 1.3, 0, 0, 1.2, -20);

let frame = 0;
renderer.setAnimationLoop(() => {
    frame++;
    if (view === "fly") {
        const t = Math.min(frame, stopFrame) / 60;
        camera.position.set(Math.sin(t * 0.7) * 0.5, 1.3, -speed * t);
        camera.lookAt(Math.sin(t * 0.7 + 0.5) * 0.8 - 0.6, 1.2, camera.position.z - 6);
    }
    renderer.render(scene, camera);
    if (log && !resident) {
        const a = renderer.virtualTextures.stats, b = VirtualTextureSystem.normals.stats;
        console.log(`VTSTAT ${JSON.stringify({ frame, coarse: +Math.max(a.coarse, b.coarse).toFixed(4), none: +Math.max(a.none, b.none).toFixed(4), requested: a.requested + b.requested, missing: a.missing + b.missing, pending: a.pending + b.pending, resident: a.resident + b.resident, loaded: a.loaded + b.loaded, evicted: a.evicted + b.evicted, memoryMB: +(a.memoryMB + b.memoryMB).toFixed(1), backend: a.backend })}`);
    }
});
