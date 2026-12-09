// Quality suite Q-Lights (docs/roadmap-quality.md, Q7): many shadow-casting local lights, selected with `view=`.
//   plaza  a night plaza, 64 shadow-casting spot lights on two rings of lamp posts, columns, crates and statues that shadow each other (high camera).
//   court  the same plaza seen from eye height between the props (shadows of many lights overlap on the walls and the ground).
// Flags (`view=plaza-<flag>`): `live` keeps the path tracer from accumulating (temporal stability), `lN` uses only N lights (`l8` is the old cap: the
// cost reference), `bN` sets the path tracer's bounces to N, `restir` turns ReSTIR GI on (pt and hybrid; off by default), `norestir` off.
// Everything is code-generated and deterministic. References: bench/reference/q-lights-<view>.png (reference tracer, 16384 spp).
import { BoxGeometry, CylinderGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, AmbientLight, PlaneGeometry, Renderer, Scene, SphereGeometry, SpotLight, renderConfig } from "nova";
import { ACESFilmicToneMapping } from "nova";

const renderer = new Renderer();
renderer.toneMapping = ACESFilmicToneMapping;   // the references were made with the Hill fit; pinned so the suite measures the lighting, not the default tone mapper (ADR 0034)
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = viewName === "court" ? "court" : "plaza";
let lightCount = 64, casting = true;
for (const f of flags) {
    if (f === "live") renderer.pt.accumulate = false;
    else if (f === "nocast") casting = false;
    else if (f === "restir") { renderer.restirGi.enabled = true; renderer.restirGi.hybrid = true; }
    else if (f === "norestir") renderer.restirGi.enabled = false;
    else if (/^l\d+$/.test(f)) lightCount = Number(f.slice(1));
    else if (/^b\d+$/.test(f)) renderer.pt.bounces = Number(f.slice(1));
}

// A small deterministic generator (the project must render the same plaza every time).
let seed = 12345;
const rnd = (): number => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

const mat = (color: number, roughness = 0.8, metalness = 0) => new MeshStandardMaterial({ color, roughness, metalness });
const stone = mat(0xc8c4b8, 0.85), brick = mat(0xa05a40, 0.9), bronze = mat(0xb08a50, 0.35, 0.9), post = mat(0x303438, 0.5, 0.6);
function add(mesh: Mesh, x: number, y: number, z: number): Mesh {
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
}

renderer.toneMappingExposure = 0.9;
scene.add(new AmbientLight(0x6070a0, 0.5));   // faint moon sky so that nothing is pure black
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 200);
const ground = new Mesh(new PlaneGeometry(80, 80), mat(0x6a6860, 0.9));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// Props: columns, crates and statues scattered over the plaza (not on the camera axis of the court view).
const column = new CylinderGeometry(0.45, 0.5, 4.5, 20), crate = new BoxGeometry(1, 1, 1), ball = new SphereGeometry(0.7, 32, 16);
for (let i = 0; i < 26; i++) {
    const a = rnd() * Math.PI * 2, r = 2.5 + rnd() * 10.5;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    const kind = i % 3;
    if (kind === 0) add(new Mesh(column, stone), x, 2.25, z);
    else if (kind === 1) {
        const s = 0.8 + rnd() * 1.4;
        const c = add(new Mesh(crate, i % 2 ? brick : stone), x, s * 0.5, z);
        c.scale.set(s, s, s * (0.8 + rnd() * 0.8));
        c.rotation.y = rnd() * Math.PI;
    } else {
        add(new Mesh(new BoxGeometry(1.2, 1.2, 1.2), stone), x, 0.6, z);
        add(new Mesh(ball, bronze), x, 1.9, z);
    }
}
// A low wall around the plaza so shadows fall on vertical surfaces too.
for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2 + 0.1;
    const w = add(new Mesh(new BoxGeometry(5.2, 2.2, 0.5), brick), Math.cos(a) * 17.5, 1.1, Math.sin(a) * 17.5);
    w.rotation.y = -a + Math.PI / 2;
}

// Lamp posts on two rings; each lamp is a spot light looking at a point on the plaza, so every ground point sees a handful of overlapping cones.
const lampRings = [{ n: 40, r: 15.5, h: 6.5 }, { n: 24, r: 9.5, h: 5.2 }];
let placed = 0;
for (const ring of lampRings) {
    for (let i = 0; i < ring.n && placed < lightCount; i++, placed++) {
        const a = ((i + 0.5 * (ring.r > 12 ? 0 : 1)) / ring.n) * Math.PI * 2;
        const x = Math.cos(a) * ring.r, z = Math.sin(a) * ring.r;
        add(new Mesh(new CylinderGeometry(0.06, 0.08, ring.h, 8), post), x, ring.h / 2, z);
        const lamp = new SpotLight(i % 3 === 0 ? 0xffd9a8 : i % 3 === 1 ? 0xfff2e0 : 0xcfe0ff, 650, 30, 0.5, 0.4);
        lamp.position.set(x, ring.h + 0.3, z);   // a lamp head above the post, so the light does not sit inside its own post
        lamp.radius = 0.08;
        const ta = rnd() * Math.PI * 2, tr = Math.sqrt(rnd()) * 11;
        const tx = Math.cos(ta) * tr, tz = Math.sin(ta) * tr;
        lamp.target.position.set(tx, 0, tz);
        lamp.castShadow = casting;
        scene.add(lamp);
    }
}

if (view === "court") {
    camera.position.set(-11.5, 1.7, 9.5);
    camera.lookAt(1.5, 1.4, -2.5);
} else {
    camera.position.set(0, 14, 19);
    camera.lookAt(0, 0.5, -1);
}

renderer.setAnimationLoop(() => renderer.render(scene, camera));
