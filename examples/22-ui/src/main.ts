// Example 22: the user interface. An RML document (ui/hud.rml: HTML/CSS-like) with Chinese, English and digits mixed, buttons that raise
// events, and values that the script updates. `scale` multiplies every size and re-rasterizes the glyphs (try 4 for a 4K screen).
// Press Return or click "Start" to add gold. `tests/ui.test.ts` checks layout, events and that text is sharp at 4x.
import { Renderer, Scene, PerspectiveCamera, Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight, AmbientLight, UI, onFrame, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = null;
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 50);
camera.position.set(0, 1.5, 6);
camera.lookAt(0, 0.5, 0);
const cube = new Mesh(new BoxGeometry(1.5, 1.5, 1.5), new MeshStandardMaterial({ color: 0x4488cc, roughness: 0.4 }));
scene.add(cube, new DirectionalLight(0xffffff, 3), new AmbientLight(0xffffff, 0.3));

// The layout is designed for 640 x 360 dp: scale 2 at 1280 x 720, scale 4 at 2560 x 1440 (the "4x" golden image).
const ui = new UI(renderer, { scale: renderer.height / 360 });
ui.loadDefaultFonts();
const hud = ui.loadFile("ui/hud.rml");
let gold = 1250;
hud.on("click", "start", () => { gold += 100; hud.element("gold").text = gold.toLocaleString("en-US"); });

onFrame(() => {
    cube.rotation.y = time.elapsed * 0.5;
    ui.frame(time.delta);
    renderer.render(scene, camera);
});
