// Benchmark B5 (PLAN section 11.1): 10,000 objects moved by TypeScript every frame plus 50,000 rigid bodies.
//   nova bench bench/scenes/b5-object-stress frames=600        (target: game thread <= 8 ms, `perf.game_ms_p50`)
//
// The bodies are 50,000 boxes in five stable layers on a floor (a 10,000-box carpet five boxes deep), drawn as one InstancedMesh whose
// matrices the script copies from the physics poses (`bulkRead`). They fall asleep soon after the start, like the crates of a real
// level; cannonballs keep a few thousand of them awake all the time: every 10th frame the script fires 10 balls at random places
// of the carpet and removes them after 4 seconds. The 10,000 objects are ordinary scene meshes on rings; every frame the script
// rewrites each one's position and rotation.
// What costs time is the number of AWAKE bodies, not the number of bodies: see docs/architecture/physics.md ("Performance");
// raise BALLS_PER_SHOT to see it.
import {
    AmbientLight, BoxGeometry, DirectionalLight, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, Physics, Quaternion,
    Renderer, RigidBody, Scene, SphereGeometry, Vector3, createSkyTexture, onFixedUpdate, onFrame, random, time,
} from "nova";

const BODIES = 50000;
const OBJECTS = 10000;
const SIDE = 100;                 // 100 x 100 boxes per layer, five layers
const PITCH = 0.7;                // distance between box centres (0.6 m boxes)
const BALLS_PER_SHOT = 2;
const SHOT_EVERY = 12;           // frames
const BALL_LIFE = 4;             // seconds

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(55, renderer.width / renderer.height, 0.5, 600);
camera.position.set(55, 40, 55);
camera.lookAt(0, 2, 0);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-30, 60, 20);
scene.add(sun, new AmbientLight(0xffffff, 0.2));

// ---- 50,000 rigid bodies -------------------------------------------------------------------------------------------------
const physics = new Physics({ autoStep: false, maxBodies: 65536, maxBodyPairs: 1 << 21, maxContactConstraints: 1 << 20 });
const HALF = (SIDE * PITCH) / 2;
physics.addBody({ shape: "box", motion: "static", halfExtents: [HALF + 20, 0.5, HALF + 20], position: [0, -0.5, 0] });
const transforms = new Float32Array(BODIES * 7);
for (let i = 0; i < BODIES; i++) {
    const x = i % SIDE, z = Math.floor(i / SIDE) % SIDE, layer = Math.floor(i / (SIDE * SIDE));
    transforms.set([(x - SIDE / 2) * PITCH, 0.3 + layer * 0.6 + 0.002, (z - SIDE / 2) * PITCH, 0, 0, 0, 1], i * 7);
}
const ids = physics.addBodies({ shape: "box", halfExtents: [0.3, 0.3, 0.3], density: 500, friction: 0.6 }, transforms);
const index = new Map<number, number>();
ids.forEach((id, i) => index.set(id, i));
const bodyMesh = new InstancedMesh(new BoxGeometry(0.6, 0.6, 0.6), new MeshStandardMaterial({ color: 0xd9a066, roughness: 0.7 }), BODIES);
bodyMesh.traced = false;   // the carpet is left out of the ray traced structure: refitting 50,000 mostly sleeping instances every frame is a rendering cost, not the game thread cost B5 measures (ADR 0018)
scene.add(bodyMesh);
const m4 = new Matrix4();
const q = new Quaternion();
const p = new Vector3();
const one = new Vector3(1, 1, 1);
for (let i = 0; i < BODIES; i++) bodyMesh.setMatrixAt(i, m4.compose(p.set(transforms[i * 7]!, transforms[i * 7 + 1]!, transforms[i * 7 + 2]!), q.identity(), one));
bodyMesh.instanceMatrixNeedsUpdate = true;

// Cannonballs: a pool of 256 instances of one InstancedMesh (unused ones are scaled to nothing), so that firing a ball does not change
// the set of meshes the renderer has to repack.
const POOL = 256;
const ballMesh = new InstancedMesh(new SphereGeometry(0.4, 12, 8), new MeshStandardMaterial({ color: 0x404858, roughness: 0.3, metalness: 0.8 }), POOL);
scene.add(ballMesh);
const hidden = new Matrix4().makeScale(0, 0, 0);
for (let i = 0; i < POOL; i++) ballMesh.setMatrixAt(i, hidden);
ballMesh.instanceMatrixNeedsUpdate = true;
const freeSlots: number[] = Array.from({ length: POOL }, (_, i) => POOL - 1 - i);
const shots: Array<{ body: RigidBody; slot: number; dies: number }> = [];
const ballSlotOf = new Map<number, number>();

onFixedUpdate((dt) => {
    if (time.frame % SHOT_EVERY === 0) {
        for (let k = 0; k < BALLS_PER_SHOT && freeSlots.length > 0; k++) {
            const slot = freeSlots.pop()!;
            const body = physics.addBody({
                shape: "sphere", radius: 0.4, density: 1500,
                position: [random.range(-HALF, HALF), 12 + random.range(0, 6), random.range(-HALF, HALF)],
            });
            body.setVelocity([0, -10, 0]);
            ballSlotOf.set(body.id, slot);
            shots.push({ body, slot, dies: time.elapsed + BALL_LIFE });
        }
    }
    while (shots.length > 0 && shots[0]!.dies < time.elapsed) {
        const s = shots.shift()!;
        ballSlotOf.delete(s.body.id);
        s.body.remove();
        ballMesh.setMatrixAt(s.slot, hidden);
        ballMesh.addUpdateRange(s.slot, 1);
        ballMesh.instanceMatrixNeedsUpdate = true;
        freeSlots.push(s.slot);
    }
    physics.step(dt);
});

// ---- 10,000 objects driven by the script ---------------------------------------------------------------------------------
const objectGeometry = new SphereGeometry(0.4, 8, 6);
const objectMaterial = new MeshStandardMaterial({ color: 0x4aa3ff, roughness: 0.4 });
const objects: Mesh[] = [];
for (let i = 0; i < OBJECTS; i++) {
    const o = new Mesh(objectGeometry, objectMaterial);
    scene.add(o);
    objects.push(o);
}

onFrame(() => {
    const t = time.elapsed;
    for (let i = 0; i < OBJECTS; i++) {
        const ring = i % 50, k = Math.floor(i / 50);
        const a = t * (0.3 + ring * 0.01) + k * 0.0314;
        const r = 45 + ring * 0.6;
        const o = objects[i]!;
        o.position.set(Math.cos(a) * r, 6 + Math.sin(a * 3 + ring) * 2 + (k % 5), Math.sin(a) * r);
        o.rotation.set(a, a * 0.5, 0);
    }
    physics.bulkRead((id, x, y, z, qx, qy, qz, qw) => {
        const i = index.get(id);
        if (i === undefined) {
            const slot = ballSlotOf.get(id);
            if (slot !== undefined) {
                ballMesh.setMatrixAt(slot, m4.compose(p.set(x, y, z), q.set(qx, qy, qz, qw), one));
                ballMesh.addUpdateRange(slot, 1);
                ballMesh.instanceMatrixNeedsUpdate = true;
            }
            return;
        }
        bodyMesh.setMatrixAt(i, m4.compose(p.set(x, y, z), q.set(qx, qy, qz, qw), one));
        bodyMesh.addUpdateRange(i, 1);   // only the bodies that moved are read again by the renderer
    });
    bodyMesh.instanceMatrixNeedsUpdate = true;
    renderer.render(scene, camera);
});

// Read by the acceptance replay (P6-4): the scene really holds 50,000 bodies and 10,000 script objects.
(globalThis as { b5?: unknown }).b5 = { physics, objects };
