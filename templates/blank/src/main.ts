// Blank starter: an empty scene that renders a background colour, and one parameter you can change while it runs.
//   nova run <project>                      start (add headless=1 frames=60 autoshot=30 for a screenshot without a window)
//   nova ctl set clear.brightness=1         from another terminal: change the parameter, then `nova ctl screenshot`
// Build the game from here: add objects to `scene`, rules in their own files (see AGENTS.md).
import { Color, PerspectiveCamera, Renderer, Scene, onFrame, param } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 0, 5);

const brightness = param("clear.brightness", 0.2, { min: 0, max: 1, step: 0.05, description: "grey level of the background" });

onFrame(() => {
    scene.background = new Color(brightness.value, brightness.value, brightness.value);
    renderer.render(scene, camera);
});
