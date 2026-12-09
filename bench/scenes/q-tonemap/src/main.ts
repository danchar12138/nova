// Q10 tone mapping card (ADR 0034): a wall of flat emissive swatches whose scene-linear colours come from swatches.json (written by tools/nova_tools/tonemap_suite.py,
// which has the same operators in numpy). The card is seen head-on at exposure 1 with nothing else in the picture, so the pixel at the centre of a swatch is the swatch colour
// after tone mapping: `nova run bench/scenes/q-tonemap tonemap=aces2 autoshot=8` and the suite compares the result with its numpy version (the check that the numpy
// operators are the shader's). 12 columns, rows from the top; swatch (i) is at column i % 12, row floor(i / 12).
import { Color, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, fs } from "nova";

const COLUMNS = 12;
const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0, 0, 0);
const swatches = fs.readJson<number[][]>("swatches.json");
const rows = Math.ceil(swatches.length / COLUMNS);
const camera = new PerspectiveCamera(30, renderer.width / renderer.height, 0.1, 100);
const size = 1, gap = 0.1, pitch = size + gap;
const width = COLUMNS * pitch, height = rows * pitch;
camera.position.set(0, 0, Math.max(width / renderer.width * renderer.height, height) * 0.5 / Math.tan((30 / 2) * Math.PI / 180) * 1.12);
const geometry = new PlaneGeometry(size, size);
swatches.forEach((c, i) => {
    const m = new Mesh(geometry, new MeshStandardMaterial({ color: 0x000000, roughness: 1, metalness: 0, emissive: new Color(c[0]!, c[1]!, c[2]!), emissiveIntensity: 1 }));
    m.position.set((i % COLUMNS - (COLUMNS - 1) / 2) * pitch, ((rows - 1) / 2 - Math.floor(i / COLUMNS)) * pitch, 0);
    scene.add(m);
});
renderer.setAnimationLoop(() => renderer.render(scene, camera));
