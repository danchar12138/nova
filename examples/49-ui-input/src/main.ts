// Example 47: typing into a UI text field. An `<input>` of an RML document gets the keyboard focus when it is clicked; while it has the focus the window
// delivers typed text (SDL text input is switched on automatically by `UI`, including input methods for Chinese), and the field edits itself
// (cursor, Backspace, Delete, Home/End). The game reads the value with `element.value` or the "change" event, and uses `ui.wantsTextInput` to leave WASD
// alone while the player types. `replays/type.json` clicks the field and types text (replay "text" events), `nova run examples/49-ui-input input=replays/type.json`.
import { Renderer, Scene, PerspectiveCamera, Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight, AmbientLight, UI, input, onFrame, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = null;
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 50);
camera.position.set(0, 1.5, 6);
camera.lookAt(0, 0.5, 0);
const cube = new Mesh(new BoxGeometry(1.5, 1.5, 1.5), new MeshStandardMaterial({ color: 0x4488cc, roughness: 0.4 }));
scene.add(cube, new DirectionalLight(0xffffff, 3), new AmbientLight(0xffffff, 0.3));

const ui = new UI(renderer, { scale: renderer.height / 720 });
ui.loadDefaultFonts();
const form = ui.loadFile("ui/form.rml");

// The game state a replay (or `nova ctl eval`) can read.
const state = { typed: "", greeting: "", cubeX: 0, wantsText: false };
(globalThis as unknown as { state: typeof state }).state = state;

form.on("change", "name", (e) => { state.typed = e.value; });
form.on("click", "greet", () => {
    state.greeting = `Hello, ${form.element("name").value}`;
    form.element("greeting").text = state.greeting;
});

onFrame(() => {
    // Letter keys move the cube, except while a text field has the focus: the key events arrive too.
    if (!ui.wantsTextInput) {
        if (input.isDown("A")) state.cubeX -= time.delta * 2;
        if (input.isDown("D")) state.cubeX += time.delta * 2;
    }
    state.wantsText = ui.wantsTextInput;
    cube.position.x = state.cubeX;
    cube.rotation.y = time.elapsed * 0.5;
    ui.frame(time.delta);
    renderer.render(scene, camera);
});
