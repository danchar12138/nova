// Quality suite Q-GI (docs/roadmap-quality.md): three indirect-lighting stress views in one procedural project, selected with `view=`.
//   room     closed room, light only through a window: a sun patch on the floor and the sky seen through the opening (interior GI, colour bleeding).
//   leak     two rooms separated by a 5 cm wall; the sun patch lies right behind the wall on one side, the camera looks along the wall from the dark
//            side. Anything that samples light through the wall (probe leaks) shows as a bright band. The only light in the dark room comes through a doorway.
//   furnace  inside a closed sphere of albedo 0.8 that emits uniformly: the converged radiance is E / (1 - 0.8), so a path tracer that stops after a few
//            bounces comes out dark (this is the energy test that a convex-sphere white furnace cannot make).
//   corridor a narrow corridor with a red and a green wall lit by a sun slot in the ceiling: the colour of the walls reaches the far end only by
//            repeated bounces.
// Everything is code-generated and deterministic. References: bench/reference/q-gi-<view>.png (reference tracer, 16384 spp), made by tools/nova_tools/quality_suite.py.
import { BackSide, BoxGeometry, DirectionalLight, LinearToneMapping, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, createSkyTexture, renderConfig } from "nova";
import { ACESFilmicToneMapping } from "nova";

const renderer = new Renderer();
renderer.toneMapping = ACESFilmicToneMapping;   // the references were made with the Hill fit; pinned so the suite measures the lighting, not the default tone mapper (ADR 0034)
const scene = new Scene();
// `view=<name>[-flag...]`: flags are for the measurement script: `live` keeps the path tracer from accumulating (denoised output, for temporal stability),
// `bN` sets the path tracer's bounces to N, `nocache` turns the radiance cache off, `restir` turns ReSTIR GI on (pt and hybrid; off by default), `norestir` off, `lodN` sets the radiance cache lodDistance, `rcsN` / `rcvN` its path stride / vertices.
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["leak", "corridor", "furnace"].includes(viewName) ? viewName : "room";
for (const f of flags) {
    if (f === "live") renderer.pt.accumulate = false;
    else if (f === "nocache") renderer.radianceCache.enabled = false;
    else if (/^lod\d+$/.test(f)) renderer.radianceCache.lodDistance = Number(f.slice(3));
    else if (/^rcs\d+$/.test(f)) { renderer.radianceCache.stride = Number(f.slice(3)); renderer.radianceCache.maxPaths = 1 << 22; }
    else if (/^rcv\d+$/.test(f)) renderer.radianceCache.vertices = Number(f.slice(3));
    else if (f === "restir") { renderer.restirGi.enabled = true; renderer.restirGi.hybrid = true; }
    else if (f === "norestir") renderer.restirGi.enabled = false;
    else if (/^rs\d+$/.test(f)) renderer.restirGi.spatialNeighbors = Number(f.slice(2));
    else if (/^rh\d+$/.test(f)) renderer.restirGi.historyCap = Number(f.slice(2));
    else if (/^rr\d+$/.test(f)) renderer.restirGi.spatialRadius = Number(f.slice(2));
    else if (f === "rnotemp") renderer.restirGi.temporal = false;
    else if (/^b\d+$/.test(f)) renderer.pt.bounces = Number(f.slice(1));
}

const mat = (color: number, roughness = 0.9) => new MeshStandardMaterial({ color, roughness, metalness: 0 });
const white = mat(0xd8d4cc), wood = mat(0x8a6040, 0.6), red = mat(0xc02820), green = mat(0x28a040), blue = mat(0x3050c0), grey = mat(0x707070);

/** Axis-aligned box by its centre and size. */
function box(w: number, h: number, d: number, x: number, y: number, z: number, material: MeshStandardMaterial): Mesh {
    const m = new Mesh(new BoxGeometry(w, h, d), material);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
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

if (view === "furnace") renderer.toneMapping = LinearToneMapping;   // pixel values decode to radiance, so the energy error can be read directly
renderer.toneMappingExposure = view === "furnace" ? 1 : view === "leak" ? 12 : 6;   // interiors are lit by a few lux through an opening
const camera = new PerspectiveCamera(65, renderer.width / renderer.height, 0.05, 200);
const ground = new Mesh(new PlaneGeometry(200, 200), mat(0x606058));
ground.rotation.x = -Math.PI / 2;
ground.position.y = -0.3;
ground.receiveShadow = true;
scene.add(ground);

if (view === "furnace") {
    const shell = new Mesh(new SphereGeometry(3, 64, 32), new MeshStandardMaterial({ color: 0xcccccc, roughness: 1, metalness: 0, emissive: 0xffffff, emissiveIntensity: 0.15, side: BackSide }));
    scene.add(shell);
    ground.visible = false;
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
} else if (view === "room") {
    // Interior 6 x 3 x 6 m (x, y, z), walls 0.2 m; a window 2 x 1.6 m in the north wall (z = -3), sun coming in from the north.
    sun([0.35, 0.6, -1], 5);
    box(6.4, 0.2, 6.4, 0, -0.1, 0, wood);                 // floor
    box(6.4, 0.2, 6.4, 0, 3.1, 0, white);                 // ceiling
    box(0.2, 3, 6.4, -3.1, 1.5, 0, red);                  // west wall
    box(0.2, 3, 6.4, 3.1, 1.5, 0, white);                 // east wall
    box(6.4, 3, 0.2, 0, 1.5, 3.1, white);                 // south wall
    box(6.4, 0.8, 0.2, 0, 0.4, -3.1, white);              // north wall around the window
    box(6.4, 0.6, 0.2, 0, 2.7, -3.1, white);
    box(2.2, 1.6, 0.2, -2.1, 1.6, -3.1, white);
    box(2.2, 1.6, 0.2, 2.1, 1.6, -3.1, white);
    box(1.2, 0.5, 1.2, -1.2, 0.25, -0.6, mat(0x3a5aa0));  // a crate and a ball on the floor give contact shadows and colour bleeding
    const ball = new Mesh(new SphereGeometry(0.4, 48, 24), mat(0xc8c0a0, 0.4));
    ball.position.set(1.0, 0.4, -0.5);
    ball.castShadow = ball.receiveShadow = true;
    scene.add(ball);
    camera.position.set(2.4, 1.5, 2.7);
    camera.lookAt(-0.6, 0.9, -1.6);
} else if (view === "leak") {
    // Outer room x -4..4, z -3..3, y 0..3. The partition at x = 0 is 5 cm thick and has a doorway at z 1.2..3. West (x < 0) is lit by the window in the
    // west wall; the sun patch covers the floor up to the partition. The camera stands in the east room, close to the partition.
    sun([-1, 0.6, 0.1], 6);
    box(8.4, 0.2, 6.4, 0, -0.1, 0, wood);
    box(8.4, 0.2, 6.4, 0, 3.1, 0, white);
    box(8.4, 3, 0.2, 0, 1.5, -3.1, white);
    box(8.4, 3, 0.2, 0, 1.5, 3.1, white);
    box(0.2, 3, 6.4, 4.1, 1.5, 0, white);
    box(0.2, 0.8, 6.4, -4.1, 0.4, 0, white);              // west wall with a window z -1..1, y 0.8..2.4
    box(0.2, 0.6, 6.4, -4.1, 2.7, 0, white);
    box(0.2, 1.6, 2.0, -4.1, 1.6, -2.0, white);
    box(0.2, 1.6, 2.0, -4.1, 1.6, 2.0, white);
    box(0.05, 3, 4.2, 0, 1.5, -0.9, white);               // the thin partition, z -3..1.2
    box(0.05, 0.4, 1.8, 0, 2.8, 2.1, white);              // lintel above the doorway
    box(0.8, 0.8, 0.8, 2.6, 0.4, 1.4, mat(0xc07030));
    camera.position.set(3.4, 1.4, -2.4);
    camera.lookAt(0.2, 0.9, 0.6);
} else {
    // Corridor x -1..1, y 0..3, z -7..7, red west wall, green east wall, blue end wall; a 1 x 2 m sun slot in the ceiling near the far end (z -3..-1).
    sun([0.15, 1, 0.1], 6);
    box(2.4, 0.2, 14.4, 0, -0.1, 0, white);
    box(0.2, 3, 14.4, -1.1, 1.5, 0, red);
    box(0.2, 3, 14.4, 1.1, 1.5, 0, green);
    box(2.4, 3, 0.2, 0, 1.5, -7.1, blue);
    box(2.4, 3, 0.2, 0, 1.5, 7.1, white);
    box(2.4, 0.2, 8.0, 0, 3.1, 3.0, white);               // ceiling z -1..7
    box(2.4, 0.2, 4.0, 0, 3.1, -5.0, white);              // ceiling z -7..-3
    box(0.7, 0.2, 2.0, -0.85, 3.1, -2.0, white);          // beside the slot (x -0.5..0.5, z -3..-1)
    box(0.7, 0.2, 2.0, 0.85, 3.1, -2.0, white);
    box(0.6, 0.6, 0.6, 0.3, 0.3, 2.0, grey);
    camera.position.set(0, 1.4, 6.4);
    camera.lookAt(0, 1.2, -6);
}

renderer.setAnimationLoop(() => renderer.render(scene, camera));
