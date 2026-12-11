// Quality suite Q-Mirror (docs/roadmap-quality.md, Q8): mirror on mirror reflections, selected with `view=`.
//   corridor  two facing mirrors (a few degrees out of parallel, so the tunnel of images bends) with a red sphere, a green box and a blue cylinder between them:
//             every object is seen in many reflections, each one a hit of the previous reflection ray.
//   chrome    chrome spheres on a brushed metal floor (roughness 0.25) in front of coloured walls: sphere in floor in sphere, a rough hit inside a smooth reflection.
//   glass     a mirror wall behind a glass sphere and a glass box, a chrome ball and a diffuse floor: the mirror shows the glass, the glass refracts the mirror.
//   gallery   a corner of two mirrors above a polished floor with a rough gold sphere (0.35), a copper sphere (0.15) and a chrome ball: rough metal in mirrors.
//   caustic-chrome, caustic-mirror, caustic-glass, caustic-pool: the conditions the views above avoid (Q11, ADR 0033), restored: the chrome view with the full 5 lux sun, the
//             corridor with a sun that is not parallel to the mirrors (its reflection falls on the floor and the far mirror) and a lamp, glass bodies in a low sun
//             that focus it on a floor, and a pool whose wavy water surface (a refractive mesh) throws a network of focus lines on the tiles of its bottom.
// Flags (`view=corridor-<flag>`): `live` keeps the path tracer from accumulating (temporal stability), `bN` sets the path tracer's bounces to N, `rbN` sets
// the hybrid reflection depth (renderer.reflectionBounces; 0 = the old single hit), `refbN` sets the reference tracer's `maxBounces` (convergence check of the reference),
// `linear` renders without a tone curve (measurements), `sunN` (caustic-pool) sets the sun to N/10 lux (a dim sun keeps the brute force's fireflies below the 8 bit clip), `nocaustic` turns the caustic map off (the path tracers then find caustics with random paths), `nomirror` removes the caster for a direct-sun control, `pathonly` also lifts the reference's firefly clamp.
// `cellN` sets the caustic map's finest cell to N mm, `phN` its photons per frame to N * 1024 and `hisN` its history to N frames, `lodN` its fine-cell distance to N m (tuning).
// Everything is code-generated and deterministic. References: bench/reference/q-mirror-<view>.png (reference tracer, 16384 spp).
import { LinearToneMapping, BoxGeometry, Color, CylinderGeometry, DirectionalLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, OpenPBRMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SphereGeometry, TorusGeometry, createSkyTexture, renderConfig } from "nova";
import { ACESFilmicToneMapping } from "nova";

const renderer = new Renderer();
renderer.toneMapping = ACESFilmicToneMapping;   // the references were made with the Hill fit; pinned so the suite measures the lighting, not the default tone mapper (ADR 0034)
const scene = new Scene();
const [viewHead, ...viewRest] = renderConfig.view.split("-");
const viewName = viewHead === "caustic" ? `caustic-${viewRest[0] ?? "chrome"}` : viewHead!;
const flags = viewHead === "caustic" ? viewRest.slice(1) : viewRest;
const view = ["chrome", "glass", "gallery", "caustic-chrome", "caustic-mirror", "caustic-glass", "caustic-pool", "caustic-flat"].includes(viewName) ? viewName : "corridor";
for (const f of flags) {
    if (f === "nocaustic") renderer.caustics.enabled = false;
    else if (f === "pathonly") { renderer.caustics.enabled = false; renderer.reference.maxRadiance = 0; }
    else if (/^cell\d+$/.test(f)) renderer.caustics.cellSize = Number(f.slice(4)) / 1000;
    else if (/^ph\d+$/.test(f)) renderer.caustics.photons = Number(f.slice(2)) * 1024;
    else if (/^his\d+$/.test(f)) renderer.caustics.history = Number(f.slice(3));
    else if (f === "lodneg") renderer.caustics.lodDistance = -1;   // TEMP experiment
    else if (/^lod\d+$/.test(f)) renderer.caustics.lodDistance = Number(f.slice(3));
    else if (/^st\d+$/.test(f)) renderer.caustics.staleFrames = Number(f.slice(2));
    else if (/^cap\d+$/.test(f)) renderer.caustics.capacity = Number(f.slice(3)) * 1024;
    else if (f === "linear") renderer.toneMapping = LinearToneMapping;
    else if (f === "live") renderer.pt.accumulate = false;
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
function floor(material: MeshStandardMaterial | OpenPBRMaterial, size = 60): Mesh {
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
} else if (view === "caustic-chrome") {
    // The chrome view as it was first built (the sun at 5 lux throws the light of the chrome spheres onto the walls and the floor), but with a satin tile floor:
    // a rough metal floor (0.25) is not a diffuse receiver, and the sun's glossy bounce on it is global illumination, not a caustic (docs/known-gaps.md).
    sun([-0.45, 0.6, 0.55], 5);
    floor(matte(0xa8a8b0, 0.25));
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
} else if (view === "caustic-mirror") {
    // The corridor (without its end wall: open to the sky) with a sun that shines into it at an angle: the left mirror throws a patch of sun on the floor and the right mirror. A lamp at the
    // open end behind the camera lights it too (a point light has a glow of its own in the images, which the mirrors would show; here it is outside every image).
    sun([0.45, 0.7, 0.55], 6);
    checker(10, 1, 0xd0c8b8, 0x585048);
    const left = box(0.1, 3.2, 12, -2, 1.6, 0, mirror);
    const right = box(0.1, 3.2, 12, 2, 1.6, 0, mirror);
    right.rotation.y = (2 * Math.PI) / 180;
    left.rotation.y = 0;
    ball(0.55, -0.6, 0.55, -1.0, matte(0xc02820, 0.35));
    box(0.8, 0.8, 0.8, 0.9, 0.4, -2.2, matte(0x28a040, 0.5)).rotation.y = 0.5;
    const lamp = new PointLight(0xffe0b0, 60);
    lamp.position.set(0.3, 2.8, 6.6);
    lamp.castShadow = true;
    scene.add(lamp);
    camera.position.set(0.3, 1.7, 5.0);
    camera.lookAt(-0.2, 0.2, -1.5);
} else if (view === "caustic-glass") {
    // Glass bodies on a floor in a low sun from behind them: the sphere focuses it into a bright spot and the box into a bar of light on the floor in front of them; a chrome ball throws a soft patch.
    sun([0.35, 0.5, -0.8], 6);
    checker(10, 1, 0xd8d0c0, 0x706858);
    ball(0.8, -0.5, 0.8, 0.0, glassMat);
    box(0.9, 1.4, 0.9, 1.5, 0.7, -0.4, glassMat).rotation.y = 0.6;
    ball(0.45, 0.6, 0.45, 1.3, chrome);
    ball(0.35, -2.4, 0.35, 0.9, matte(0xc02820, 0.35));
    camera.position.set(0.6, 1.5, 5.0);
    camera.lookAt(0.6, 0.4, -0.2);
} else if (view === "caustic-flat") {
    // The analytic check of the caustic map (ADR 0033): one flat mirror and a diffuse floor. The sun's reflection adds R x direct irradiance to the lit floor; `nomirror` keeps only direct sun.
    // Do not use `nocaustic` as a direct-light control: reference then estimates caustics by brute-force paths instead of the photon map.
    sun([0.5, 0.6, 0.1], flags.includes("sun0") ? 0 : 2);   // `sun0`: the same scene without the sun (what the sky alone does)
    // Match the independent Lambertian receiver; a dielectric specular lobe biases a direct-light denominator.
    floor(new OpenPBRMaterial({ baseColor: new Color(0xcccccc), specularWeight: 0 }));
    if (flags.includes("water")) {
        // `water`: a flat water sheet (5 x 5 m, ior 1.33) 0.8 m above the floor instead of the mirror (small: the map holds a limited number of voxels, see `capacity`): the floor gets the sun's flux less the Fresnel loss, whatever the index is.
        const sheet = new Mesh(new PlaneGeometry(5, 5), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.0, transmission: 1, ior: 1.33, thickness: 0.0 }));
        sheet.rotation.x = -Math.PI / 2;
        sheet.position.y = 0.8;
        sheet.castShadow = sheet.receiveShadow = true;
        scene.add(sheet);
    } else if (!flags.includes("nomirror")) box(0.1, 3, 10, -2, 1.5, 0, mirror);
    camera.position.set(2.5, 5.5, 5.0);
    camera.lookAt(0.5, 0, 0);
} else if (view === "caustic-pool") {
    // A pool: tiles on the bottom, a wavy water surface 0.8 m above them (a refractive sheet, index 1.33) and a low sun. The waves are a sum of sines, deterministic.
    const sunFlag = flags.find((f) => /^sun\d+$/.test(f));
    sun([0.25, 0.75, 0.45], sunFlag ? Number(sunFlag.slice(3)) / 10 : 6);   // `sun0`: the sky alone
    renderer.caustics.cellSize = 0.025;   // water makes fine focus lines: a finer voxel than the default (0.03) for a sharper network
    checker(8, 0.5, 0xd8e0e8, 0x7898b0);
    const water = new PlaneGeometry(8, 8, 200, 200);
    const pos = water.getAttribute("position")!;
    const waves: [number, number, number, number, number][] = [[0.8, 0.3, 0.020, 7.1, 0.0], [-0.6, 0.9, 0.012, 11.3, 1.3], [0.1, -1.0, 0.016, 5.3, 2.1], [0.7, -0.7, 0.007, 17.0, 0.7], [-1.0, -0.2, 0.006, 23.0, 2.9]];
    for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i);
        let h = 0;
        if (!flags.includes("flat")) for (const [dx, dy, amp, k, ph] of waves) h += amp * Math.sin((dx * x + dy * y) * k + ph);   // `flat`: no waves (the energy check)
        pos.setXYZ(i, x, y, h);
    }
    water.computeVertexNormals();
    water.computeBoundingBox();
    water.computeBoundingSphere();
    const sheet = new Mesh(water, new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.0, transmission: 1, ior: 1.33, thickness: 0.0 }));
    sheet.rotation.x = -Math.PI / 2;
    sheet.position.y = 0.8;
    sheet.castShadow = sheet.receiveShadow = true;
    scene.add(sheet);
    box(8.4, 1.0, 0.2, 0, 0.5, -4.1, matte(0xb89870, 0.8));
    box(0.2, 1.0, 8.4, -4.1, 0.5, 0, matte(0xb89870, 0.8));
    box(0.2, 1.0, 8.4, 4.1, 0.5, 0, matte(0xb89870, 0.8));
    ball(0.35, -1.0, 0.35, -1.0, matte(0xc02820, 0.35));
    camera.position.set(0.5, 3.4, 4.2);
    camera.lookAt(0.0, 0.0, -0.6);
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
