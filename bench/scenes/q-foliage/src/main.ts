// Quality suite Q-Foliage (docs/roadmap-quality.md, Q3): foliage and virtual meshes in the ray traced effects, selected with `view=`.
//   mirror  a mirror pond in front of a bank with a broadleaf tree, a leaf card tree, bushes and grass clumps: the foliage must be in the reflection.
//   lamp    dusk: a shadow casting point light in front of a leaf card tree, a bush and grass, a white wall behind: the shadows of the leaves on the wall and the ground.
//   bleed   a sunlit broadleaf tree beside a white wall and a white floor: the green light bounced from the leaves onto the white surfaces (global illumination).
//   dapple  a leaf card tree in low sun over a white floor: the light that falls through the gaps of the crown, seen from under it.
//   rock    a virtual mesh (a rock of 262144 triangles, a near instance and a far one) in front of a mirror wall, chrome-ish: the silhouette and the normals of the
//           object in the mirror depend on the stand-in the ray tracer has of it.
//   rock2   the same rock, matte stone, close to the mirror and seen from near: the silhouette and the shading of its far side in the mirror fill a good part of the picture.
// Flags (`view=mirror-<flag>`): `live` keeps the path tracer from accumulating (temporal stability), `bN` sets the path tracer's bounces to N, `old` is the state
// before Q3 (the vegetation is not in the ray tracing structures, the virtual mesh has one stand-in of 8192 triangles), `rN` sets the vegetation's ray triangles
// budget scale (`r0` = no proxies, as `old` for the plants), `lodN` sets the finest stand-in of the virtual mesh to N thousand triangles, `nocaustic` turns the caustic map off
// (the mirror pond and the mirror wall are caustic casters since Q11, ADR 0033).
// Everything is code-generated and deterministic. References: bench/reference/q-foliage-<view>.png (reference tracer, 16384 spp; it traces the real plants and the
// full resolution virtual mesh).
import { createSpecies, legacyStyle } from "../../../../tests/fixtures/vegetation";
import {
    BoxGeometry, DirectionalLight, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, VirtualGeometry, VirtualMesh, Vegetation, createSkyTexture,
    renderConfig, type VegetationGround, type VegetationPlant,
} from "nova";
import { ACESFilmicToneMapping } from "nova";

const renderer = new Renderer();
renderer.toneMapping = ACESFilmicToneMapping;   // the references were made with the Hill fit; pinned so the suite measures the lighting, not the default tone mapper (ADR 0034)
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["lamp", "bleed", "dapple", "rock", "rock2"].includes(viewName!) ? viewName! : "mirror";
let old = false, finestStandIn = 0;
for (const f of flags) {
    if (f === "live") renderer.pt.accumulate = false;
    else if (f === "old") old = true;
    else if (f === "nocaustic") renderer.caustics.enabled = false;
    else if (/^b\d+$/.test(f)) renderer.pt.bounces = Number(f.slice(1));
    else if (/^lod\d+$/.test(f)) finestStandIn = Number(f.slice(3)) * 1000;
}

const matte = (color: number, roughness = 0.8) => new MeshStandardMaterial({ color, roughness, metalness: 0 });
const metal = (color: number, roughness: number) => new MeshStandardMaterial({ color, roughness, metalness: 1 });
const flat: VegetationGround = { height: { size: 400 }, heightAt: () => 0, normalAt: () => [0, 1, 0] };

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
function plane(material: MeshStandardMaterial, w: number, d: number, x = 0, y = 0, z = 0): Mesh {
    const g = new Mesh(new PlaneGeometry(w, d), material);
    g.rotation.x = -Math.PI / 2;
    g.position.set(x, y, z);
    g.receiveShadow = true;
    scene.add(g);
    return g;
}
function box(w: number, h: number, d: number, x: number, y: number, z: number, material: MeshStandardMaterial): Mesh {
    const m = new Mesh(new BoxGeometry(w, h, d), material);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
}
let seed = 4242;
const rnd = (): number => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
/** Grass clumps scattered over the rectangle x0..x1, z0..z1. */
function meadow(n: number, x0: number, x1: number, z0: number, z1: number): VegetationPlant[] {
    return Array.from({ length: n }, () => ({ species: "grass", x: x0 + rnd() * (x1 - x0), z: z0 + rnd() * (z1 - z0), scale: 1.2 + rnd() * 1.2 }));
}
/** Vegetation with hand placed plants only (probability 0 turns the rule based placement off), still air, shadows from all species. */
function plants(list: VegetationPlant[], camera: PerspectiveCamera): Vegetation {
    const species = (["broadleaf", "canopy", "conifer", "bush", "grass"] as const).map((k) => createSpecies(k, { probability: 0, castShadow: true, rayBudget: 512 }));
    const v = new Vegetation({ ...legacyStyle(), terrain: flat, species, plants: list, traced: !old && !flags.includes("r0") });
    v.wind.speed = 0;
    scene.add(v);
    v.prewarm(camera);
    return v;
}

renderer.toneMappingExposure = 1.0;
const camera = new PerspectiveCamera(55, renderer.width / renderer.height, 0.05, 300);

if (view === "mirror") {
    sun([-0.45, 0.55, 0.7], 4);
    plane(matte(0x8a7f68, 0.9), 60, 40, 0, 0, -10);
    plane(metal(0xc8d0d8, 0.02), 14, 14, 0, 0.012, 3);   // the mirror pond
    plants([
        { species: "broadleaf", x: -4.2, z: -7.5, scale: 1.0 }, { species: "canopy", x: 2.8, z: -8.5, scale: 1.1 }, { species: "bush", x: -0.8, z: -4.2, scale: 1.2 },
        { species: "bush", x: 5.4, z: -4.6, scale: 1.0 }, ...meadow(46, -7, 7, -6.2, -3.6),
    ], camera);
    camera.position.set(0.6, 1.25, 7.0);
    camera.lookAt(0.0, 1.7, -5);
} else if (view === "lamp") {
    sun([0.2, 0.12, 0.4], 0.12);
    plane(matte(0x9a9488, 0.9), 40, 30, 0, 0, -2);
    box(16, 6, 0.3, 0, 3, -7.5, matte(0xe6e2da, 0.9));
    plants([{ species: "canopy", x: -1.2, z: -3.2, scale: 1.0 }, { species: "bush", x: 2.6, z: -3.6, scale: 1.3 }, ...meadow(36, -5, 5, -5.5, -1.0)], camera);
    const lamp = new PointLight(0xffe2b8, 900, 30);
    lamp.position.set(1.8, 3.0, 2.2);
    lamp.radius = 0.12;
    lamp.castShadow = true;
    scene.add(lamp);
    camera.position.set(-2.4, 1.7, 7.6);
    camera.lookAt(0.2, 2.3, -4);
} else if (view === "bleed") {
    // The sun is behind the wall: the face of the wall that the camera sees is in shade and lit by the sky and by the green light of the crown beyond.
    sun([0.7, 0.55, 0.3], 4.5);
    plane(matte(0xe8e6e0, 0.9), 60, 40, 0, 0, 0);
    box(0.3, 3.2, 16, 0, 1.6, -4, matte(0xe8e6e0, 0.9));
    box(1.2, 1.2, 1.2, -1.3, 0.6, -0.6, matte(0xe8e6e0, 0.9)).rotation.y = 0.5;
    plants([{ species: "broadleaf", x: -6.3, z: -3.0, scale: 1.2 }, { species: "broadleaf", x: -6.8, z: 3.0, scale: 0.95 }], camera);
    camera.position.set(-2.6, 1.6, 8.5);
    camera.lookAt(-3.2, 2.0, -3);
} else if (view === "dapple") {
    sun([0.5, 0.5, 0.45], 5);
    plane(matte(0xe6e2d8, 0.9), 60, 40, 0, 0, 0);
    plants([{ species: "canopy", x: 0.5, z: -1.5, scale: 1.35 }, { species: "canopy", x: -4.8, z: -4.5, scale: 1.0 }], camera);
    camera.position.set(-1.2, 1.4, 8.6);
    camera.lookAt(-0.2, 2.8, -1.5);
} else {
    sun([0.35, 0.6, 0.55], 4);
    plane(matte(0x6e6a60, 0.9), 40, 30, 0, 0, 0);
    const mirror = box(10, 3.6, 0.1, 0, 1.8, -3.2, metal(0xf2f2f2, 0.0));
    mirror.castShadow = false;
    const frame = metal(0x2a2a2e, 0.5);
    for (const [w, h, x, y] of [[10.3, 0.12, 0, 3.66], [10.3, 0.12, 0, -0.06], [0.12, 3.6, -5.06, 1.8], [0.12, 3.6, 5.06, 1.8]] as const) box(w, h, 0.18, x, y, -3.2, frame).castShadow = false;
    const container = VirtualGeometry.bake(".nova/vg/q-foliage.nvg", [{ kind: "rock", seed: 7, triangles: 262144 }]);
    const close = view === "rock2";
    const copper = close ? new MeshStandardMaterial({ color: 0xb08a68, roughness: 0.7, metalness: 0 }) : new MeshStandardMaterial({ color: 0xc88a60, roughness: 0.16, metalness: 1 });
    const rocks = new VirtualMesh(container, 0, copper, 3);
    const place = (i: number, x: number, z: number, s: number, yaw: number): void => {
        const m = new Matrix4().makeRotationY(yaw).multiply(new Matrix4().makeScale(s, s, s));
        m.setPosition(x, s * 0.9, z);
        rocks.setMatrixAt(i, m);
    };
    if (close) {
        place(0, -0.7, -1.9, 0.8, 0.4);
        place(1, 1.9, -1.2, 0.5, 2.0);
        place(2, -3.2, 2.5, 0.5, 1.0);
    } else {
        place(0, -1.4, -1.1, 1.0, 0.4);
        place(1, 2.2, 0.6, 0.55, 2.0);
        place(2, -4.2, 3.5, 0.5, 1.0);
    }
    rocks.castShadow = rocks.receiveShadow = true;
    if (old) rocks.rayLodTriangles = [8192];
    else if (finestStandIn > 0) rocks.rayLodTriangles = [2048, 16384, finestStandIn];
    scene.add(rocks);
    if (close) {
        camera.position.set(0.9, 1.2, 1.9);
        camera.lookAt(-0.3, 0.9, -3.2);
    } else {
        camera.position.set(2.6, 1.4, 5.4);
        camera.lookAt(-0.6, 1.0, -1.5);
    }
}

renderer.setAnimationLoop(() => renderer.render(scene, camera));
