// 3D starter: a sunlit stage with PBR materials, a spinning cube and an orbiting camera. It is set up for the best image the GPU can carry:
// a physical sky and sun, shadows, global illumination, ambient occlusion, reflections, bloom and the best upscaler (see applyQuality below).
// The rules are in scene.ts (no rendering, so tests can run them).
//   nova run <project>                        Left/Right (or A/D) orbit the camera
//   nova ctl set cube.speed=3 render.mode=pt  change parameters while it runs (render.* are the renderer's settings: nova ctl param.list)
//   nova ctl screenshot                       look at the result
//   nova review <project>                     scan for slow or ugly settings (docs/howto/top-quality-and-performance.md)
import {
    Atmosphere, BoxGeometry, DirectionalLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene,
    SphereGeometry, applyQuality, bakeTexture, input, onFrame, param, patterns, registerState, time,
} from "nova";
import { Spinner, orbitPosition } from "./scene";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 20000);

// Sky: a physical atmosphere lights the scene (image-based lighting, aerial perspective). A low sun gives long shadows and warm light.
const atmosphere = new Atmosphere();
atmosphere.setSunElevation(28, 40);   // degrees above the horizon, azimuth
atmosphere.groundAlbedo = [0.09, 0.14, 0.045];   // what lies beyond the lawn matches it, so the horizon has no seam
renderer.atmosphere = atmosphere;
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 60;
scene.add(sun);
atmosphere.sun = sun;   // the light follows the sun's direction and takes the sunlight's color
renderer.toneMappingExposure = atmosphere.suggestedExposure();   // suggestedExposure follows the sun's height
renderer.post.get("bloom")!.enabled = true;         // soft glow around highlights
renderer.post.get("vignette")!.enabled = true;      // a little darkening toward the corners

// Stage: a stone plaza on a lawn, and a ring of materials that show what the lighting does (metal, clear coat, rough, glossy).
const stone = bakeTexture(256, 256, (u, v) => patterns.stone(u, v, { seed: 4, light: [0.7, 0.68, 0.64], dark: [0.45, 0.44, 0.42] }));
stone.repeat = [8, 8];   // one tile = 3 m
const plaza = new Mesh(new PlaneGeometry(24, 24), new MeshStandardMaterial({ map: stone, roughness: 0.7 }));
plaza.rotation.x = -Math.PI / 2;
plaza.position.y = 0.01;
plaza.receiveShadow = true;
const lawn = bakeTexture(256, 256, (u, v) => patterns.grass(u, v, { seed: 2, a: [0.2, 0.32, 0.12], b: [0.34, 0.46, 0.18] }));
lawn.repeat = [375, 375];   // one tile = 8 m on the 3 km lawn
const ground = new Mesh(new PlaneGeometry(3000, 3000), new MeshStandardMaterial({ map: lawn, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground, plaza);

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
    sphere.position.set(Math.sin(angle) * 3.2, 0.5, Math.cos(angle) * 3.2);
    sphere.castShadow = true;
    sphere.receiveShadow = true;
    scene.add(sphere);
});

const cube = new Mesh(new BoxGeometry(1.2, 1.2, 1.2), new MeshStandardMaterial({ color: 0xe8a33d, metalness: 0.4, roughness: 0.35 }));
cube.castShadow = true;
cube.receiveShadow = true;
scene.add(cube);

// Quality: picks the preset for this graphics card (low .. ultra): shadows, GI, AO, reflections, ray tracing, dynamic resolution. The
// engine settings that go with it are in nova.json "render" (best upscaler, render mode "auto"). Call it after the scene has its sun.
applyQuality(renderer, "auto", scene);

const speed = param("cube.speed", 1, { min: 0, max: 10, step: 0.1, description: "cube rotation in radians per second" });
const spinner = new Spinner();
let orbit = 0.35;   // camera angle around the stage, radians
(globalThis as unknown as { spinner: Spinner }).spinner = spinner;   // reachable from `nova ctl eval`
registerState("spinner", () => ({ angle: spinner.angle }));

onFrame(() => {
    spinner.step(time.delta, speed.value);
    cube.position.set(0, 0.6, 0);
    cube.rotation.y = spinner.angle;
    const turn = (input.isDown("Right") || input.isDown("D") ? 1 : 0) - (input.isDown("Left") || input.isDown("A") ? 1 : 0);
    orbit += turn * time.delta;
    const [x, y, z] = orbitPosition(orbit, 7.5, 2.6);
    camera.position.set(x, y, z);
    camera.lookAt(0, 0.6, 0);
    renderer.render(scene, camera);
});
