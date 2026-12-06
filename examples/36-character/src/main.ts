// Example 36: characters. Three procedural humanoids (no asset files):
//  - the one in the middle walks, turns and stops by motion matching (CharacterController) with foot locking, wears a cape (cloth simulation),
//    strand hair that moves with the head (Hair) and an expressive face (FaceRig);
//  - the one on the left reaches for a moving target with the right hand and looks at the walker (FullBodyIK) and is hit every two seconds,
//    which the springs of PhysicalAnimation show;
//  - the one on the right is a crowd character: one cheap mesh, the same animation.
// `tests/locomotion.test.ts` checks the motion matching and the 2 cm foot slide limit without a window.
import {
    AmbientLight, BoxGeometry, ClothMaterial, Color, DirectionalLight, FaceRig, FullBodyIK, Hair, Mesh, MeshStandardMaterial, PerspectiveCamera, PhysicalAnimation, Renderer,
    Scene, SkinMaterial, CharacterController, createCape, createHumanoid, createSkyTexture, humanoidMotionDatabase, onFrame, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(35, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.5, 6.2);
camera.lookAt(0, 1.0, 0);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-4, 8, 6);
sun.castShadow = true;
scene.add(sun, new AmbientLight(0xffffff, 0.2));
const floor = new Mesh(new BoxGeometry(20, 0.2, 20), new MeshStandardMaterial({ color: 0x778877, roughness: 0.9 }));
floor.position.y = -0.1;
floor.receiveShadow = true;
scene.add(floor);

// the walker
const walker = createHumanoid({ skin: new SkinMaterial(), shirt: new ClothMaterial({ baseColor: new Color(0x2d4f8f) }) });
scene.add(walker.root);
const controller = new CharacterController(walker, humanoidMotionDatabase(walker), { position: [0, 0], heading: 0 });
const hair = new Hair(walker, { style: "bob", color: 0x4a2f1c });
const cape = createCape(walker);
scene.add(cape.mesh);
const face = new FaceRig(walker);
face.setExpression("happy", 0.6);

// the one that reaches and gets hit
const reacher = createHumanoid({ skin: new SkinMaterial() });
reacher.root.position.set(-2.2, 0, 0.4);
reacher.root.rotation.y = 0.5;
scene.add(reacher.root);
reacher.animator.play("idle");
const ik = new FullBodyIK(reacher);
const physical = new PhysicalAnimation(reacher);
const reacherHair = new Hair(reacher, { style: "short", color: 0x1c1410 });

// a crowd member
const extra = createHumanoid({ crowd: true });
extra.root.position.set(2.4, 0, 0.2);
extra.root.rotation.y = -0.5;
scene.add(extra.root);
extra.animator.play("walk");

let t = 0;
let nextHit = 2;
onFrame(() => {
    const dt = 1 / 60;
    t += dt;
    // walker: a circle of radius 1.6 m at 1.5 m/s, a pause with a stop every 6 s
    const phase = t % 8;
    const moving = phase < 6;
    const a = t * 0.9;
    controller.setInput(moving ? [Math.sin(a) * 1.5, Math.cos(a) * 1.5] : [0, 0]);
    controller.update(dt);
    face.update(dt);
    hair.update(dt, camera);
    cape.update(dt);

    // reacher
    reacher.animator.update(dt);
    ik.reach("hand.R", [-0.35 + 0.1 * Math.sin(t * 2), 1.35 + 0.15 * Math.cos(t * 1.7), 0.45], 1);
    const w = walker.root.position;
    ik.look([(w.x - reacher.root.position.x) * 0.9, 1.6, (w.z - reacher.root.position.z) * 0.9], 0.8);
    ik.solve();
    if (t > nextHit) { physical.hit("chest", [0, 0, -1], 5); nextHit += 2; }
    physical.update(dt);
    reacher.update();
    reacherHair.update(dt, camera);

    extra.animator.update(dt);
    renderer.render(scene, camera);
});
void time;
