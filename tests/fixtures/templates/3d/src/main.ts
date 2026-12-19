// 3D starter: a sunlit valley with terrain, rule-based vegetation, rocks, a material study and an orbiting establishing camera.
// The rules are in scene.ts (no rendering, so tests can run them).
//   nova run <project>                        Left/Right (or A/D) orbit the camera
//   nova ctl set cube.speed=3 render.mode=pt  change parameters while it runs (render.* are the renderer's settings: nova ctl param.list)
//   nova ctl screenshot                       look at the result
//   nova review <project>                     scan for slow or ugly settings (docs/howto/top-quality-and-performance.md)
import { legacySpecies, legacyStyle } from "{{engine}}/tests/fixtures/vegetation";
import {
    Atmosphere, BoxGeometry, DirectionalLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene,
    SphereGeometry, Terrain, Vegetation, applyQuality, bakeTexture, input, onFrame, param, patterns, registerState, renderConfig, time,
} from "nova";
import { Spinner, orbitPosition } from "./scene";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 20000);
const view = renderConfig.view;

// Sky: a physical atmosphere lights the scene (image-based lighting, aerial perspective). A low sun gives long shadows and warm light.
const atmosphere = new Atmosphere();
atmosphere.setSunElevation(view === "backlit" ? 16 : view === "after-rain" ? 57 : 42, view === "backlit" ? 208 : 40);
atmosphere.groundAlbedo = [0.09, 0.14, 0.045];   // what lies beyond the lawn matches it, so the horizon has no seam
renderer.atmosphere = atmosphere;
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 60;
scene.add(sun);
atmosphere.sun = sun;   // the light follows the sun's direction and takes the sunlight's color
renderer.toneMappingExposure = atmosphere.suggestedExposure();   // suggestedExposure follows the sun's height
renderer.autoExposure = false;
renderer.surfaceWeather.wetness = view === "after-rain" ? 0.6 : 0;
renderer.post.get("bloom")!.enabled = true;         // soft glow around highlights
renderer.post.get("vignette")!.enabled = true;      // a little darkening toward the corners

// Landscape layers: broad valley forms, terrain-driven ground, a seeded forest and rule-placed rock debris.
const terrain = new Terrain({ size: 1024, seed: 4, preset: "valley", heightScale: 0.32 });
scene.add(terrain);
const vegetation = new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain: {
    height: terrain.height,
    heightAt: (x, z) => terrain.heightAt(x, z),
    normalAt: (x, z) => Math.max(Math.abs(x), Math.abs(z)) <= 12 ? [1, 0, 0] : terrain.normalAt(x, z),
}, seed: 8, range: 0.8 });
vegetation.tags.push("look:clustered-vegetation");
scene.add(vegetation);

// Material study on a small stone pad inside the vegetation, with scale and contact shadows preserved.
const stone = bakeTexture(256, 256, (u, v) => patterns.stone(u, v, { seed: 4, light: [0.7, 0.68, 0.64], dark: [0.45, 0.44, 0.42] }));
stone.repeat = [8, 8];   // one tile = 3 m
const groundY = terrain.heightAt(0, 0);
const plaza = new Mesh(new PlaneGeometry(24, 24), new MeshStandardMaterial({ map: stone, roughness: 0.7 }));
plaza.rotation.x = -Math.PI / 2;
plaza.position.y = groundY + 0.01;
plaza.receiveShadow = true;
scene.add(plaza);

const ball = new SphereGeometry(0.5, 64, 32);
const materials = [
    new MeshStandardMaterial({ color: 0xffc766, metalness: 1, roughness: 0.18 }),                     // polished gold
    new MeshPhysicalMaterial({ color: 0xb01c1c, metalness: 0, roughness: 0.45, clearcoat: 1, clearcoatRoughness: 0.05 }),   // car paint
    new MeshStandardMaterial({ color: 0x2f6fd0, metalness: 0, roughness: 0.9 }),                      // matte plastic
    new MeshStandardMaterial({ color: 0xd8d8dc, metalness: 1, roughness: 0.55 }),                     // brushed steel
];
materials.forEach((material, i) => {
    const sphere = new Mesh(ball, material);
    const angle = (i / materials.length) * Math.PI * 2 + 0.6;
    sphere.position.set(Math.sin(angle) * 3.2, groundY + 0.5, Math.cos(angle) * 3.2);
    sphere.castShadow = true;
    sphere.receiveShadow = true;
    scene.add(sphere);
});

const cube = new Mesh(new BoxGeometry(1.2, 1.2, 1.2), new MeshStandardMaterial({ color: 0xe8a33d, metalness: 0.4, roughness: 0.35 }));
cube.castShadow = true;
cube.receiveShadow = true;
scene.add(cube);

// Quality: picks the preset for this graphics card (low .. ultra): shadows, GI, AO, reflections, ray tracing, dynamic resolution. The
// render settings are fixed in nova.json; "auto" preset resolves to the same "high" tier on every machine. Call after the scene has its sun.
applyQuality(renderer, "auto", scene);

const speed = param("cube.speed", 1, { min: 0, max: 10, step: 0.1, description: "cube rotation in radians per second" });
const spinner = new Spinner();
let orbit = 0.35;   // fixed establishing orbit, radians
const views: Record<string, [number, number, number, number]> = {
    hero: [0.4, 17, 3, 1.1], reverse: [3.5, 16, 4, 1.2], establishing: [0.35, 28, 12, 2],
    eye: [0.65, 13, 1.65, 1.2], detail: [0.1, 4.2, 1.4, 0.65],
    backlit: [0.4, 17, 3, 1.1], "after-rain": [0.4, 17, 3, 1.1],
};
(globalThis as unknown as { spinner: Spinner }).spinner = spinner;   // reachable from `nova ctl eval`
registerState("spinner", () => ({ angle: spinner.angle }));

onFrame(() => {
    spinner.step(time.delta, speed.value);
    cube.position.set(0, groundY + 0.61, 0);
    cube.rotation.y = spinner.angle;
    const turn = (input.isDown("Right") || input.isDown("D") ? 1 : 0) - (input.isDown("Left") || input.isDown("A") ? 1 : 0);
    orbit += turn * time.delta;
    const [angle, distance, height, subjectY] = views[view] ?? [orbit, 28, 12, 2];
    const [x, y, z] = orbitPosition(angle, distance, groundY + height);
    camera.position.set(x, y, z);
    camera.lookAt(0, groundY + subjectY, 0);
    terrain.update(camera);
    vegetation.update(camera, time.elapsed);
    renderer.render(scene, camera);
});
