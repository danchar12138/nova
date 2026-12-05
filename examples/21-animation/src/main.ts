// Example 21: skeletal animation. Four copies of one skinned character: (1) idle, (2) walk, (3) idle with a wave on the arm (a masked
// override layer) and the "puff" morph target, (4) a crossfade between idle and walk with the arm reaching a moving target (two-bone IK).
// Press B to show the skeletons. `tests/animation.test.ts` checks the pose maths without a window.
import {
    BoxGeometry, DebugView, DirectionalLight, AmbientLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene,
    createSkyTexture, input, onFrame, time,
} from "nova";
import { loadCharacters } from "./scene";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(40, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.5, 7.5);
camera.lookAt(0, 1.0, 0);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-4, 8, 6);
sun.castShadow = true;
scene.add(sun, new AmbientLight(0xffffff, 0.2));
const floor = new Mesh(new BoxGeometry(14, 0.2, 6), new MeshStandardMaterial({ color: 0x778877, roughness: 0.9 }));
floor.position.y = -0.1;
floor.receiveShadow = true;
scene.add(floor);

const characters = await loadCharacters(scene);
const [a, b, c, d] = characters.map((x) => x.animator);
a!.play("idle");
b!.play("walk");
c!.play("idle");
c!.setLayer("wave", "wave", { mode: "override", maskRoot: "upperArm" });
c!.setLayer("puff", "puff", { mode: "additive", weight: 1 });
d!.play("idle");
const debug = new DebugView(renderer);

onFrame(() => {
    const dt = time.delta;
    // Every second the fourth character switches between idle and walk with a 0.3 s crossfade.
    d!.play(Math.floor(time.elapsed) % 2 === 0 ? "idle" : "walk", { fade: 0.3 });
    d!.setIk("reach", { root: "upperArm", mid: "foreArm", end: "hand", target: [0.5 + 0.1 * Math.sin(time.elapsed * 2), 1.3 + 0.2 * Math.cos(time.elapsed * 2), 0.2], pole: [0.5, 1.6, -1], weight: 0.8 });
    for (const x of characters) x.animator.update(dt);
    const show = input.isDown("b");
    if (show) for (const x of characters) debug.skeleton(x.animator, x.scene.matrixWorld.elements);
    renderer.render(scene, camera);
    if (show) debug.render(camera); else renderer.ui = null;
});
