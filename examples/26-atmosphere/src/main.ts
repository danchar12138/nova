// Example 26: physically based atmosphere (Rayleigh + Mie + ozone, multiple scattering, aerial perspective) and a day/night cycle.
// The sun position is a function of the frame counter, so `nova record examples/26-atmosphere frames=592` renders the same contact sheet
// every time: 592 frames cover 04:30 to 20:00 (sunrise, noon, sunset, dusk, night). The sky lights the scene (the environment map is rendered
// from the atmosphere whenever the sun moves) and tints the sun light; mountains up to 40 km away show the aerial perspective.
import {
    BoxGeometry, ConeGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, Atmosphere,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
renderer.atmosphere = atmosphere;
// The exposure follows the daylight (a function of the sun elevation, so the sequence is deterministic and has no adaptation lag).

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 200000);
camera.position.set(0, 2.2, 14);
camera.lookAt(-60, 18, -34);

// Ground and a ring of mountains at 3 to 40 km.
const grass = new MeshStandardMaterial({ color: 0x66744a, roughness: 0.95 });
const rock = new MeshStandardMaterial({ color: 0x7a746c, roughness: 0.9 });
const ground = new Mesh(new PlaneGeometry(400000, 400000), grass);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
let seed = 11;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
for (let i = 0; i < 28; i++) {
    const angle = (i / 28) * Math.PI * 2 + random() * 0.2;
    const distance = 3000 + Math.pow(random(), 1.4) * 37000;
    const height = 400 + random() * 1800;
    const mountain = new Mesh(new ConeGeometry(height * (0.9 + random() * 0.8), height, 7), rock);
    mountain.position.set(Math.sin(angle) * distance, height / 2, -Math.cos(angle) * distance);
    mountain.rotation.y = random() * 6;
    scene.add(mountain);
}

// A few objects near the camera for the sun light and shadows.
const sphereGeometry = new SphereGeometry(0.9, 48, 24);
const boxGeometry = new BoxGeometry(1, 1, 1);
for (let i = 0; i < 9; i++) {
    const material = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 + 0.07 * i, metalness: i < 3 ? 1 : 0 });
    material.color.setHSL(0.08 * i, 0.35, 0.6);
    const mesh = new Mesh(i % 2 ? sphereGeometry : boxGeometry, material);
    mesh.position.set(-14 + i * 3.4, i % 2 ? 0.9 : 0.5, -4 - (i % 3) * 3);
    if (i % 2 === 0) mesh.scale.set(1.2, 1 + (i % 4) * 0.6, 1.2);
    mesh.position.y = i % 2 ? 0.9 : mesh.scale.y / 2;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
}

const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 80;
scene.add(sun);
atmosphere.sun = sun;   // the light follows the sun and takes the sunlight color of the atmosphere

// The sky changes a hundredfold within minutes at sunrise and sunset, so the clock is paced by how much the picture changes: every frame
// advances the displayed brightness by about EV_STEP stops (plus a base pace of 12 frames per hour for the slow parts of the day), which
// puts most of the frames into the two twilights. FRAMES frames cover 04:30 to 20:00 and loop.
const FIRST_HOUR = 4.5, LAST_HOUR = 20.0, EV_STEP = 0.02, BASE_FRAMES_PER_HOUR = 10, DT = 0.005;
const COMPENSATION = 0.55, MAX_EXPOSURE = 24;   // exposure makes up 55% of the light loss, up to 24x
const clock: number[] = [0];
let lastEv = 0;
for (let h = FIRST_HOUR; h <= LAST_HOUR; h += DT) {
    atmosphere.setTimeOfDay(h, { latitude: 45, dayOfYear: 172 });
    // Displayed brightness (stops): the light that is left after the exposure made up for part of the loss.
    const ev = Math.log2(atmosphere.suggestedExposure(COMPENSATION, MAX_EXPOSURE)) - Math.log2(atmosphere.suggestedExposure(1, 1e12));
    clock.push(clock[clock.length - 1]! + (h === FIRST_HOUR ? 0 : Math.abs(ev - lastEv) / EV_STEP) + BASE_FRAMES_PER_HOUR * DT);
    lastEv = ev;
}
const FRAMES = Math.ceil(clock[clock.length - 1]!);
function hourAt(frame: number): number {
    const target = Math.min(frame % FRAMES, clock[clock.length - 1]!);
    let i = 1;
    while (i < clock.length - 1 && clock[i]! < target) i++;
    const f = (target - clock[i - 1]!) / Math.max(clock[i]! - clock[i - 1]!, 1e-9);
    return FIRST_HOUR + (i - 1 + f) * DT;
}
console.log(`atmosphere example: ${FRAMES} frames per day`);

let frame = 0;
(globalThis as any).renderer = renderer;
(globalThis as any).atmosphere = atmosphere;
renderer.setAnimationLoop(() => {
    atmosphere.setTimeOfDay(hourAt(frame), { latitude: 45, dayOfYear: 172 });
    renderer.toneMappingExposure = atmosphere.suggestedExposure(COMPENSATION, MAX_EXPOSURE);
    frame++;
    renderer.render(scene, camera);
});
