// Quality suite Q-Mirror (docs/roadmap-quality.md, Q8): mirror on mirror reflections, selected with `view=`.
//   corridor  two facing mirrors (a few degrees out of parallel, so the tunnel of images bends) with a red sphere, a green box and a blue cylinder between them:
//             every object is seen in many reflections, each one a hit of the previous reflection ray.
//   chrome    chrome spheres on a brushed metal floor (roughness 0.25) in front of coloured walls: sphere in floor in sphere, a rough hit inside a smooth reflection.
//   glass     a mirror wall behind a glass sphere and a glass box, a chrome ball and a diffuse floor: the mirror shows the glass, the glass refracts the mirror.
//   gallery   a corner of two mirrors above a polished floor with a rough gold sphere (0.35), a copper sphere (0.15) and a chrome ball: rough metal in mirrors.
// Flags (`view=corridor-<flag>`): `live` keeps the path tracer from accumulating (temporal stability), `bN` sets the path tracer's bounces to N, `rbN` sets
// the hybrid reflection depth (renderer.reflectionBounces; 0 = the old single hit), `refbN` sets the reference tracer's `maxBounces` (convergence check of the reference).
// Everything is code-generated and deterministic. References: bench/reference/q-mirror-<view>.png (reference tracer, 16384 spp).
import { BoxGeometry, CylinderGeometry, DirectionalLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, TorusGeometry, createSkyTexture, renderConfig } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["chrome", "glass", "gallery"].includes(viewName) ? viewName : "corridor";
for (const f of flags) {
    if (f === "live") renderer.pt.accumulate = false;
    else if (/^b\d+$/.test(f)) renderer.pt.bounces = Number(f.slice(1));
    else if (/^rb\d+$/.test(f)) renderer.reflectionBounces = Number(f.slice(2));
    else if (/^refb\d+$/.test(f)) renderer.reference.maxBounces = Number(f.slice(4));
}

const matte = (color: number, roughness = 0.8) => new MeshStandardMaterial({ color, roughness, metalness: 0 });
const metal = (color: number, roughness: number) => new MeshStandardMaterial({ color, roughness, metalness: 1 });
const mirror = metal(0xf2f2f2, 0.0);
const chrome = metal(0xe8e8ec, 0.03);
const glassMat = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.0, transmission: 1, ior: 1.5, thickness: 0.6 });

function place(mesh: Mesh, x: number, y: number, z: number): Mesh {
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
}
function box(w: number, h: number, d: number, x: number, y: number, z: number, material: MeshStandardMaterial | MeshPhysicalMaterial): Mesh {
    return place(new Mesh(new BoxGeometry(w, h, d), material), x, y, z);
}
function ball(r: number, x: number, y: number, z: number, material: MeshStandardMaterial | MeshPhysicalMaterial): Mesh {
    return place(new Mesh(new SphereGeometry(r, 64, 32), material), x, y, z);
}
function sun(dir: [number, number, number], intensity: number): void {
    const len = Math.hypot(...dir);
    scene.environment = createSkyTexture({ sunDirection: [dir[0] / len, dir[1] / len, dir[2] / len] });
    scene.backgroundEnvironment = true;
    const light = new DirectionalLight(0xfff0dd, intensity);
    light.position.set((dir[0] / len) * 60, (dir[1] / len) * 60, (dir[2] / len) * 60);
    light.lookAt(0, 0, 0);
    light.castShadow = true;
    light.shadow.distance = 80;
    scene.add(light);
}
function floor(material: MeshStandardMaterial, size = 60): Mesh {
    const g = new Mesh(new PlaneGeometry(size, size), material);
    g.rotation.x = -Math.PI / 2;
    g.receiveShadow = true;
    scene.add(g);
    return g;
}
const frameMat = metal(0x2a2a2e, 0.5);
/** A dark frame bar around a mirror panel (so that its edge shows): `w` x `h` panel at (x, y, z) facing +z (`facing` "x": facing +x). */
function frame(w: number, h: number, x: number, y: number, z: number, facing: "z" | "x"): void {
    const t = 0.12;
    const b = (bw: number, bh: number, dx: number, dy: number): void => {
        const m = facing === "z" ? box(bw, bh, 0.16, x + dx, y + dy, z, frameMat) : box(0.16, bh, bw, x, y + dy, z + dx, frameMat);
        m.castShadow = false;
    };
    b(w + 2 * t, t, 0, h / 2 + t / 2);
    b(w + 2 * t, t, 0, -h / 2 - t / 2);
    b(t, h, -w / 2 - t / 2, 0);
    b(t, h, w / 2 + t / 2, 0);
}
/** A checker floor from alternating tiles (the reflections of a flat colour are hard to judge). */
function checker(half: number, tile: number, a: number, b: number): void {
    const ma = matte(a, 0.7), mb = matte(b, 0.7);
    for (let i = -half; i < half; i++) {
        for (let j = -half; j < half; j++) {
            const t = new Mesh(new PlaneGeometry(tile, tile), (i + j) & 1 ? ma : mb);
            t.rotation.x = -Math.PI / 2;
            t.position.set((i + 0.5) * tile, 0, (j + 0.5) * tile);
            t.receiveShadow = true;
            scene.add(t);
        }
    }
}

renderer.toneMappingExposure = 1.0;
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.05, 200);

if (view === "corridor") {
    sun([0.0, 0.7, 0.714], 4);
    checker(10, 1, 0xd0c8b8, 0x585048);
    // Two mirrors 4 m apart, the right one turned 2 degrees: the images curve away.
    const left = box(0.1, 3.2, 12, -2, 1.6, 0, mirror);
    const right = box(0.1, 3.2, 12, 2, 1.6, 0, mirror);
    right.rotation.y = (2 * Math.PI) / 180;
    left.rotation.y = 0;
    box(4.1, 3.2, 0.2, 0, 1.6, -6.1, matte(0x3a5aa8));   // end wall
    ball(0.55, -0.6, 0.55, 0.5, matte(0xc02820, 0.35));
    box(0.8, 0.8, 0.8, 0.7, 0.4, -1.5, matte(0x28a040, 0.5)).rotation.y = 0.5;
    place(new Mesh(new CylinderGeometry(0.3, 0.3, 1.6, 32), matte(0x3050c0, 0.4)), 0.2, 0.8, 2.6);
    camera.position.set(1.1, 1.5, 5.4);
    camera.lookAt(-1.0, 1.3, -2);
} else if (view === "chrome") {
    sun([-0.45, 0.6, 0.55], 2.5);
    floor(metal(0xb4b4bc, 0.25));
    box(14, 4, 0.3, 0, 2, -5, matte(0xc05030, 0.7));
    box(0.3, 4, 10, -6, 2, 0, matte(0x3060b0, 0.7));
    box(0.3, 4, 10, 6, 2, 0, matte(0x40a050, 0.7));
    ball(0.9, -1.6, 0.9, -0.5, chrome);
    ball(0.6, 0.9, 0.6, 0.6, chrome);
    ball(0.45, 2.4, 0.45, -1.4, metal(0xd4a050, 0.08));
    const ring = place(new Mesh(new TorusGeometry(0.7, 0.18, 24, 64), matte(0xe0d040, 0.4)), -3.2, 0.2, 1.2);
    ring.rotation.x = -Math.PI / 2;
    camera.position.set(1.2, 1.1, 5.6);
    camera.lookAt(-0.3, 0.7, -0.5);
} else if (view === "glass") {
    sun([0.35, 0.7, 0.6], 5);
    checker(10, 1, 0xd8d0c0, 0x706858);
    box(9, 3.4, 0.1, 0, 1.7, -2.6, mirror);   // the mirror wall
    frame(9, 3.4, 0, 1.7, -2.6, "z");
    ball(0.8, -0.9, 0.8, -0.2, glassMat);
    box(0.9, 1.4, 0.9, 1.3, 0.7, 0.3, glassMat).rotation.y = 0.6;
    ball(0.5, 0.2, 0.5, 1.6, chrome);
    ball(0.35, -2.2, 0.35, 0.9, matte(0xc02820, 0.35));
    ball(0.35, 2.7, 0.35, -1.5, matte(0x3050c0, 0.35));
    camera.position.set(1.0, 1.3, 5.2);
    camera.lookAt(-0.1, 0.8, -1);
} else {
    sun([0.3, 0.8, 0.5], 4);
    floor(metal(0x9a9aa2, 0.04), 30);
    // A corner of two mirrors (retro reflection: every object appears three times, in the images of the images).
    const wallA = box(7, 3.2, 0.1, 0, 1.6, -3, mirror);
    const wallB = box(0.1, 3.2, 7, -3, 1.6, 0.5, mirror);
    frame(7, 3.2, 0, 1.6, -3, "z");
    frame(7, 3.2, -3, 1.6, 0.5, "x");
    wallA.castShadow = wallB.castShadow = false;
    ball(0.7, -1.4, 0.7, -1.2, metal(0xe0b048, 0.35));
    ball(0.5, 0.3, 0.5, -2.2, metal(0xc87a50, 0.15));
    ball(0.4, -0.2, 0.4, 0.4, chrome);
    box(0.7, 0.7, 0.7, -2.6, 0.35, 0.2, matte(0xb02820, 0.4)).rotation.y = 0.4;
    box(0.5, 1.2, 0.5, 1.4, 0.6, -0.8, matte(0x2890a0, 0.4));
    camera.position.set(2.6, 1.3, 3.2);
    camera.lookAt(-1.2, 0.7, -1.6);
}

renderer.setAnimationLoop(() => renderer.render(scene, camera));
