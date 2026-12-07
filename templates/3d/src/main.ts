// 3D starter: a lit scene with a ground, a spinning cube and an orbiting camera. The rules are in scene.ts (no rendering, so tests can run them).
//   nova run <project>                        Left/Right (or A/D) orbit the camera
//   nova ctl set cube.speed=3 render.mode=pt  change parameters while it runs (render.* are the renderer's settings: nova ctl param.list)
//   nova ctl screenshot                       look at the result
import {
    AmbientLight, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene,
    createSkyTexture, input, onFrame, param, registerState, time,
} from "nova";
import { Spinner, orbitPosition } from "./scene";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(55, renderer.width / renderer.height, 0.1, 200);

const ground = new Mesh(new PlaneGeometry(20, 20), new MeshStandardMaterial({ color: 0x777777, roughness: 0.9 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
const cube = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0xe8a33d, metalness: 0.4, roughness: 0.35 }));
cube.castShadow = true;
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-6, 10, 5);
sun.castShadow = true;
scene.add(ground, cube, sun, new AmbientLight(0xffffff, 0.2));

const speed = param("cube.speed", 1, { min: 0, max: 10, step: 0.1, description: "cube rotation in radians per second" });
const spinner = new Spinner();
let orbit = 0.6;   // camera angle around the cube, radians
(globalThis as unknown as { spinner: Spinner }).spinner = spinner;   // reachable from `nova ctl eval`
registerState("spinner", () => ({ angle: spinner.angle }));

onFrame(() => {
    spinner.step(time.delta, speed.value);
    cube.position.set(0, 0.5, 0);
    cube.rotation.y = spinner.angle;
    const turn = (input.isDown("Right") || input.isDown("D") ? 1 : 0) - (input.isDown("Left") || input.isDown("A") ? 1 : 0);
    orbit += turn * time.delta;
    const [x, y, z] = orbitPosition(orbit, 5, 2.5);
    camera.position.set(x, y, z);
    camera.lookAt(0, 0.5, 0);
    renderer.render(scene, camera);
});
