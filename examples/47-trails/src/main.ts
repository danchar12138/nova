// Example 47: ribbon trails and mesh particles. A sword swing leaves an additive ribbon behind its tip (the trail follows an offset in the blade's space),
// three glowing projectiles circle with colored ribbons, one of them with an alpha blended smoke ribbon, and an impact throws debris: ParticleSystems whose
// particles are small solid meshes (shards and cubes lit by the sun and sky, glowing icospheres) with the same emitter options as sprite particles.
// Everything is driven by the frame counter, so the golden image does not depend on timing. Trails and mesh particles write their motion vectors, so
// `upscaler=dlss` and TAA do not smear them (run `nova run examples/47-trails upscaler=dlss`).
import {
    BoxGeometry, DirectionalLight, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, ParticleSystem, PerspectiveCamera, PlaneGeometry, Renderer, RibbonTrails,
    Scene, SphereGeometry, createSkyTexture,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 200);
camera.position.set(0, 1.9, 6.2);
camera.lookAt(0.2, 1.2, 0);

const ground = new Mesh(new PlaneGeometry(80, 80), new MeshStandardMaterial({ color: 0x4d5a3a, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
scene.add(ground);
const pillar = new Mesh(new BoxGeometry(0.9, 2.2, 0.9), new MeshStandardMaterial({ color: 0x8a8378, roughness: 0.8 }));
pillar.position.set(3.2, 1.1, -0.5);
scene.add(pillar);
const sun = new DirectionalLight(0xfff2dd, 3);
sun.position.set(4, 7, 5);
scene.add(sun);

// The sword: a group at the hand, the blade a child; the ribbon follows the tip (0, 1.15, 0) in the group's space.
const hand = new Group();
hand.position.set(-2.6, 1.0, 0.4);
const blade = new Mesh(new BoxGeometry(0.12, 1.15, 0.03), new MeshStandardMaterial({ color: 0xb8bcc4, metalness: 0, roughness: 0.35 }));
blade.position.y = 0.575;
hand.add(blade);
scene.add(hand);

// Two looks: a hot additive ribbon (sword, projectiles) and an alpha blended smoke ribbon.
const fire = new RibbonTrails({ name: "fire", lifetime: 0.45, width: [0.16, 0.01], colorStart: [4.5, 2, 0.45, 1], colorEnd: [1.4, 0.2, 0.03, 0.25], minDistance: 0.03 });
const smoke = new RibbonTrails({ name: "smoke", lifetime: 1.1, width: [0.12, 0.45], colorStart: [0.22, 0.22, 0.24, 0.5], colorEnd: [0.3, 0.3, 0.32, 0], blend: "alpha", edgeSoftness: 1 });
renderer.effects.add(smoke);
renderer.effects.add(fire);
const swordTrail = fire.create();
swordTrail.target = hand;
swordTrail.offset = [0, 1.15, 0];
const bolts = [0, 1, 2].map((i) => {
    const mesh = new Mesh(new SphereGeometry(0.09, 16, 8), new MeshBasicMaterial({ color: i === 0 ? 0x66ccff : i === 1 ? 0xff7744 : 0xaaff66 }));
    scene.add(mesh);
    return { mesh, trail: fire.create(), smoke: i === 1 ? smoke.create() : null };
});

// Impact debris: solid shards and cubes (lit), and glowing embers (unlit icospheres), thrown from the pillar.
const debris = new ParticleSystem({
    name: "debris", capacity: 2000, rate: 0, mesh: "shard", shape: "sphere", position: [2.7, 1.2, 0.0], size: [0.2, 0, 0], direction: [-1, 0.8, 0.3], spread: 55,
    speed: [3, 7], lifetime: [2.2, 3], sizeStart: 0.28, sizeEnd: 0.28, sizeRandom: 0.5, spin: 9, colorStart: [0.55, 0.5, 0.45, 1], colorEnd: [0.55, 0.5, 0.45, 1],
    gravity: [0, -9.81, 0], drag: 0.2, collision: { ground: 0, restitution: 0.35, friction: 0.5 }, seed: 3,
});
const chunks = new ParticleSystem({
    name: "chunks", capacity: 500, rate: 0, mesh: "cube", shape: "sphere", position: [2.7, 1.2, 0.0], size: [0.2, 0, 0], direction: [-1, 0.6, 0.2], spread: 40,
    speed: [2, 5], lifetime: [2.5, 3.2], sizeStart: 0.2, sizeEnd: 0.2, sizeRandom: 0.4, spin: 5, colorStart: [0.7, 0.62, 0.5, 1], colorEnd: [0.7, 0.62, 0.5, 1],
    gravity: [0, -9.81, 0], collision: { ground: 0, restitution: 0.25, friction: 0.6 }, seed: 5,
});
const embers = new ParticleSystem({
    name: "embers", capacity: 1000, rate: 0, mesh: "icosphere", lit: false, shape: "sphere", position: [2.7, 1.2, 0.0], size: [0.15, 0, 0], direction: [-1, 1, 0.2], spread: 70,
    speed: [2, 6], lifetime: [1.0, 1.8], sizeStart: 0.08, sizeEnd: 0.0, colorStart: [7, 2.2, 0.3, 1], colorEnd: [2, 0.3, 0, 1], gravity: [0, -6, 0], seed: 7,
    collision: { ground: 0, restitution: 0.4, friction: 0.3 },
});
for (const system of [debris, chunks, embers]) renderer.effects.add(system);

let frame = 0;
renderer.setAnimationLoop(() => {
    const t = frame / 60;
    hand.rotation.z = -1.9 + Math.sin(t * 3.2) * 1.5;    // the swing
    hand.rotation.y = 0.35;
    bolts.forEach((b, i) => {
        const a = t * (1.3 + i * 0.35) + i * 2.1;
        b.mesh.position.set(Math.cos(a) * (3.4 - i * 0.4), 1.0 + i * 0.55 + Math.sin(a * 2) * 0.3, Math.sin(a) * 1.6 - 0.6);
        b.trail.setPosition(b.mesh.position.x, b.mesh.position.y, b.mesh.position.z);
        b.smoke?.setPosition(b.mesh.position.x, b.mesh.position.y, b.mesh.position.z);
    });
    if (frame % 90 === 40) {
        debris.burst(70);
        chunks.burst(16);
        embers.burst(120);
    }
    renderer.render(scene, camera);
    frame++;
});
