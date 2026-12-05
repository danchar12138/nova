// Example 19: rigid-body physics. A pyramid of 21 boxes is hit by a ball at frame 60. The physics world steps itself at the fixed
// rate (60 Hz) and the meshes follow their bodies. Press P to show the physics wireframe. `tests/physics.test.ts` checks the
// resting heights, a ray, and that two runs end in the same state.
import { AmbientLight, DirectionalLight, PerspectiveCamera, Renderer, Scene, DebugDraw, createSkyTexture, input, onFrame, time } from "nova";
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
const debug = new DebugDraw();
let launched = false;

onFrame(() => {
    if (!launched && time.frame >= 60) {
        launched = true;
        demo.ball.setVelocity([22, 4, 0]);
    }
    if (input.isDown("p")) {
        const { positions, colors } = demo.physics.debugLines([0, 3, 0], 40);
        for (let i = 0; i < colors.length; i++) {
            const c = colors[i]!;
            debug.line([positions[i * 6]!, positions[i * 6 + 1]!, positions[i * 6 + 2]!], [positions[i * 6 + 3]!, positions[i * 6 + 4]!, positions[i * 6 + 5]!], [(c & 255) / 255, ((c >> 8) & 255) / 255, ((c >> 16) & 255) / 255, 1]);
        }
    }
    renderer.render(scene, camera);
});
