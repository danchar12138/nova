// Example 23: spatial audio. A listener (blue) at the origin, three looping tones (cross markers: green = clear, red = occluded by the
// wall) and the physics wall between the listener and the middle tone. The picture is the debug view; with a sound card you hear the
// tones pan, fade with distance and muffle behind the wall. `tests/audio.test.ts` checks the logged bearing, attenuation and
// occlusion against the geometry and the mixed left/right levels.
import {
    AmbientLight, BoxGeometry, DebugView, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, onFrame,
} from "nova";
import { buildDemo } from "./scene";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 100);
camera.position.set(14, 12, 14);
camera.lookAt(0, 0, -2);
scene.add(new DirectionalLight(0xffffff, 3), new AmbientLight(0xffffff, 0.3));
const floor = new Mesh(new BoxGeometry(30, 0.1, 30), new MeshStandardMaterial({ color: 0x556655, roughness: 0.9 }));
floor.position.y = -0.05;
const wall = new Mesh(new BoxGeometry(6, 4, 0.5), new MeshStandardMaterial({ color: 0xaa8866, roughness: 0.7 }));
wall.position.set(0, 1, -4);
scene.add(floor, wall);

const demo = buildDemo();
const debug = new DebugView(renderer);
let frame = 0;
onFrame(() => {
    demo.audio.update();
    if (frame++ % 60 === 0) demo.audio.logSources();
    debug.audio(demo.audio);
    renderer.render(scene, camera);
    debug.render(camera);
});
