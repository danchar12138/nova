// Example 19: rigid-body physics. A pyramid of 21 boxes is hit by a ball at frame 60. The physics world steps itself at the fixed
// rate (60 Hz) and the meshes follow their bodies. Press P to show the physics wireframe. `tests/physics.test.ts` checks the
// resting heights, a ray, and that two runs end in the same state.
import { AmbientLight, DirectionalLight, PerspectiveCamera, Renderer, Scene, DebugView, createSkyTexture, input, onFrame, time } from "nova";
import { buildDemo } from "./scene";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 200);
camera.position.set(-6, 7, 20);
camera.lookAt(-1, 3, 0);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-10, 25, 15);
sun.castShadow = true;
scene.add(sun, new AmbientLight(0xffffff, 0.2));

const demo = buildDemo(scene);
const debug = new DebugView(renderer);
let launched = false;

onFrame(() => {
    if (!launched && time.frame >= 60) {
        launched = true;
        demo.ball.setVelocity([22, 4, 0]);
    }
    const showPhysics = input.isDown("p");
    if (showPhysics) debug.physics(demo.physics, [0, 3, 0], 40);
    renderer.render(scene, camera);
    if (showPhysics) debug.render(camera);
    else renderer.ui = null;
});
