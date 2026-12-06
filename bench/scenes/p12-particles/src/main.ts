// Benchmark P12-2 (PLAN section 12.15): one million GPU particles in hybrid mode. A single system with a pool of 1,000,000 particles is fed with
// 250,000 per second (lifetime 4 s), so the pool is full after four seconds. The particles are pushed around by turbulence and wind, fall on the
// ground (depth buffer collision) and are splatted into the frame as soft additive sparks.
//   nova bench bench/scenes/p12-particles runs=3 frames=600 windowed=1 mode=hybrid upscaler=dlss quality=quality   (target: >= 60 fps)
// The alive count is read back after 8 s of simulated time and written to .nova/p122.json.
import {
    Atmosphere, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, ParticleSystem, PerspectiveCamera, PlaneGeometry, Renderer, Scene, fs, onFrame,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(19);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 500);
camera.position.set(0, 7, 24);
camera.lookAt(0, 5, 0);

const ground = new Mesh(new PlaneGeometry(200, 200), new MeshStandardMaterial({ color: 0x4a5238, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
for (let i = 0; i < 5; i++) {
    const pillar = new Mesh(new BoxGeometry(2, 6 + i, 2), new MeshStandardMaterial({ color: 0x8a7a6a, roughness: 0.8 }));
    pillar.position.set(-8 + i * 4, (6 + i) / 2, -2);
    pillar.castShadow = true;
    scene.add(pillar);
}
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 80;
scene.add(sun);
atmosphere.sun = sun;

const particles = new ParticleSystem({
    name: "million", capacity: 1_000_000, rate: 250_000, shape: "box", position: [0, 6, 0], size: [18, 5, 14], direction: [0, 1, 0], spread: 180, speed: [0, 1.2],
    lifetime: [3.9, 4.1], sizeStart: 0.05, sizeEnd: 0.035, colorStart: [1.2, 2.2, 5.0, 0.6], colorEnd: [4.0, 1.2, 0.4, 0],
    gravity: [0, -1.5, 0], drag: 0.4, turbulence: { strength: 4, scale: 0.35, speed: 0.6 }, wind: { velocity: [1.5, 0, 0.4], weight: 0.5 },
    collision: { ground: 0, restitution: 0.3, friction: 0.5, depth: 0.3 }, softDistance: 0.05,
});
particles.maxStep = 1 / 30;
renderer.effects.add(particles);

let frame = 0;
let reported = false;
async function report(): Promise<void> {
    const data: Float32Array = await particles.readback();
    let alive = 0;
    for (let i = 0; i < particles.capacity; i++) if (data[i * 12 + 3]! < data[i * 12 + 7]!) alive++;
    fs.writeFile(".nova/p122.json", JSON.stringify({ alive, capacity: particles.capacity, frame }));
}
onFrame(() => {
    frame++;
    if (!reported && frame >= 480) { reported = true; void report(); }
    renderer.render(scene, camera);
});
