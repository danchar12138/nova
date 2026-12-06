// Example 37: GPU particles. A campfire (lit smoke + fire sparks that bounce off the ground), a fountain of streaked water drops that splash on
// the scene geometry through the depth buffer, and a swarm that uses a replacement update stage (shaders/swirl_update.slang): the particle
// emit / update / render stages are Slang shaders sharing one parameter block (lib/shaders/nova/particledata.slang), and each can be swapped.
import {
    Atmosphere, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, ParticleSystem, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene,
    SphereGeometry, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(18.2);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();

const camera = new PerspectiveCamera(55, renderer.width / renderer.height, 0.1, 500);
camera.position.set(0, 2.2, 9);
camera.lookAt(0, 1.4, 0);

const ground = new Mesh(new PlaneGeometry(80, 80), new MeshStandardMaterial({ color: 0x55603f, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
const rock = new Mesh(new SphereGeometry(1.1, 48, 24), new MeshStandardMaterial({ color: 0x808080, roughness: 0.7 }));
rock.position.set(3.4, 0.6, -1);
rock.scale.y = 0.6;
rock.castShadow = true;
scene.add(rock);
const block = new Mesh(new BoxGeometry(1.6, 1, 1.6), new MeshStandardMaterial({ color: 0x907060, roughness: 0.8 }));
block.position.set(-3.5, 0.5, -1.5);
block.castShadow = true;
scene.add(block);

const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 60;
scene.add(sun);
atmosphere.sun = sun;

const glow = new PointLight(0xff8a30, 40, 10);
glow.position.set(0, 0.8, 0);
scene.add(glow);

// Campfire: embers and flames are radiance (emissive); the smoke is an albedo lit by the sun and the sky.
const flames = new ParticleSystem({
    name: "flames", capacity: 20000, rate: 2500, shape: "sphere", position: [0, 0.25, 0], size: [0.18, 0, 0], direction: [0, 1, 0], spread: 14, speed: [0.6, 1.4],
    lifetime: [0.5, 1.0], sizeStart: 0.28, sizeEnd: 0.05, sizeRandom: 0.4, colorStart: [6, 2.2, 0.35, 0.5], colorEnd: [0.6, 0.05, 0, 0],
    gravity: [0, 0, 0], buoyancy: 3.2, drag: 0.8, turbulence: { strength: 5, scale: 1.5, speed: 1.4 }, softDistance: 0.15,
});
const smoke = new ParticleSystem({
    name: "smoke", capacity: 20000, rate: 280, shape: "sphere", position: [0, 1.0, 0], size: [0.2, 0, 0], direction: [0, 1, 0], spread: 10, speed: [0.5, 1.0],
    lifetime: [3.5, 5.5], sizeStart: 0.35, sizeEnd: 1.8, sizeRandom: 0.5, colorStart: [0.18, 0.17, 0.16, 0.5], colorEnd: [0.18, 0.17, 0.16, 0],
    gravity: [0, 0, 0], buoyancy: 0.7, drag: 0.5, turbulence: { strength: 1.4, scale: 0.45, speed: 0.3 }, wind: { velocity: [1.2, 0, 0.3], weight: 0.3 }, lit: true,
    softDistance: 0.6, maxRadius: 40,
});
const sparks = new ParticleSystem({
    name: "sparks", capacity: 30000, rate: 400, shape: "sphere", position: [0, 0.6, 0], size: [0.12, 0, 0], direction: [0, 1, 0], spread: 55, speed: [2, 5.5],
    lifetime: [0.8, 1.8], sizeStart: 0.025, sizeEnd: 0.01, colorStart: [30, 9, 1.2, 1], colorEnd: [4, 0.5, 0, 0], streak: 0.035, turbulence: { strength: 3, scale: 2, speed: 2 },
    collision: { ground: 0, restitution: 0.35, friction: 0.4 }, softDistance: 0.05,
});
// A fountain: the drops are streaks that bounce off the rock (depth buffer collision) and die on the ground.
const fountain = new ParticleSystem({
    name: "fountain", capacity: 60000, rate: 6000, position: [3.4, 3.2, -1], shape: "point", direction: [-0.2, 1, 0], spread: 14, speed: [3.5, 5.5],
    lifetime: [2.0, 2.6], sizeStart: 0.03, sizeEnd: 0.03, colorStart: [0.6, 0.8, 1.0, 0.7], colorEnd: [0.6, 0.8, 1.0, 0.7], gravity: [0, -9.81, 0], streak: 0.03,
    collision: { ground: 0, kill: false, restitution: 0.15, friction: 0.5, depth: 0.4 }, lit: true, softDistance: 0.05,
});
// The swarm uses a project-provided update stage: particles circle a point and are pulled toward a moving target.
const swarm = new ParticleSystem({
    name: "swarm", capacity: 40000, rate: 4000, shape: "sphere", position: [-3.5, 2.6, -1.5], size: [1.2, 0, 0], direction: [0, 1, 0], spread: 180, speed: [0, 0.5],
    lifetime: [8, 10], sizeStart: 0.05, sizeEnd: 0.03, colorStart: [0.2, 1.4, 2.4, 0.8], colorEnd: [0.2, 1.4, 2.4, 0.8], softDistance: 0.05,
    shaders: { update: "swirl_update.slang" }, user: [[-3.5, 2.6, -1.5, 2.2], [1.8, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]],
});
for (const system of [flames, smoke, sparks, fountain, swarm]) renderer.effects.add(system);

(globalThis as any).renderer = renderer;
(globalThis as any).particles = { flames, smoke, sparks, fountain, swarm };
renderer.setAnimationLoop(() => {
    glow.intensity = 40 * (0.85 + 0.15 * Math.sin(time.elapsed * 13) * Math.sin(time.elapsed * 7.1));
    renderer.render(scene, camera);
});
