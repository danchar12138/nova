// Example 06: loads a glTF model (DamagedHelmet from the Khronos sample assets; run `nova fetch --bench` once to download it),
// lights it with a sun, a fill light and ambient light, and turns it slowly.
// The model is baked on first use into .nova/cache (cached by content hash), so later runs start fast.
import {
    AmbientLight, Color, DirectionalLight, GLTFLoader, PerspectiveCamera, PointLight, Renderer, Scene, onFrame,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0x15181d);

const camera = new PerspectiveCamera(40, renderer.width / renderer.height, 0.05, 100);
camera.position.set(0, 0.2, 3.2);

const gltf = await new GLTFLoader().loadAsync("bench:damaged-helmet/DamagedHelmet.glb");
const helmet = gltf.scene;
scene.add(helmet);

const sun = new DirectionalLight(0xfff2e0, 4);
sun.position.set(3, 4, 5);
sun.lookAt(0, 0, 0);
scene.add(sun);
const fill = new PointLight(0x88aaff, 30);
fill.position.set(-3, 1, 2);
scene.add(fill);
scene.add(new AmbientLight(0xffffff, 0.5));

(globalThis as any).helmet = helmet;
onFrame((dt) => {
    helmet.rotation.y += dt * 0.4;
    renderer.render(scene, camera);
});
