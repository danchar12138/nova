// For the original hot-reload texture, run nova fetch --test-data assets first (ADR 0075).

// Example 48: asset hot reload. A texture (assets/paint.bmp) and a glTF model (assets/quad.gltf + quad.bin) are loaded from files. While the example runs, replace
// or edit any of those files (paint it in an image editor, re-export the model): within a fraction of a second the same `Texture`, `Mesh`, geometry and material
// objects show the new content, without restarting and without losing the camera or the game state. A file that is half written or broken keeps the old content
// and is tried again. `onAssetReload` tells the game; `nova ctl reload what=assets` reloads everything by hand.
import { AmbientLight, DirectionalLight, GLTFLoader, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, TextureLoader, onAssetReload, onFrame, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = null;
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 50);
camera.position.set(0, 0.5, 5);
camera.lookAt(0, 0.5, 0);
scene.add(new DirectionalLight(0xffffff, 3), new AmbientLight(0xffffff, 0.4));

const paint = new TextureLoader().load("assets/paint.bmp");
const panel = new Mesh(new PlaneGeometry(1.6, 1.6), new MeshStandardMaterial({ map: paint, roughness: 0.6 }));
panel.position.x = -1.2;
scene.add(panel);
const model = new GLTFLoader();
let quad = null as Awaited<ReturnType<GLTFLoader["loadAsync"]>> | null;
model.load("assets/quad.gltf", (gltf) => { quad = gltf; gltf.scene.position.set(0.4, -0.3, 0); gltf.scene.scale.setScalar(1.6); scene.add(gltf.scene); });

// What a test or `nova ctl eval` can read.
const state = { reloads: [] as string[], get textureSize(): number { return paint.width; }, get vertices(): number { let n = 0; quad?.scene.traverse((o) => { if (o instanceof Mesh) n = o.geometry.vertexCount; }); return n; } };
(globalThis as unknown as { state: typeof state }).state = state;
onAssetReload((e) => state.reloads.push(`${e.kind}:${e.path}:${e.ok ? "ok" : "failed"}`));

onFrame(() => {
    panel.rotation.y = Math.sin(time.elapsed) * 0.3;
    renderer.render(scene, camera);
});
