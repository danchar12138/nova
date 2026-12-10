import { AmbientLight, bakeTexture, Color, createPhotometricPreset, DirectionalLight, Mesh, MeshStandardMaterial,
    PerspectiveCamera, PlaneGeometry, Renderer, Scene, renderConfig } from "nova";

const renderer = new Renderer();
renderer.surfaceDetail = !renderConfig.view.includes("plain");
renderer.gi.enabled = false;
renderer.ao.enabled = false;
renderer.ssr.enabled = false;

const scene = new Scene();
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 200);
camera.position.set(0, 0, 5);
camera.lookAt(0, 0, 0);
const sun = new DirectionalLight(0xffffff, 2);
sun.position.set(3, 2, 2);
if (renderConfig.view === "window") {
    const lighting = createPhotometricPreset("window");
    scene.add(lighting.key);
    if (lighting.fill) scene.add(lighting.fill);
    renderer.autoExposure = renderer.physicalExposure = false;
    renderer.toneMappingExposure = lighting.exposure;
} else {
    scene.add(new AmbientLight(0xffffff, 0.3), sun);
}

const geo = new PlaneGeometry(7, 6);
const map = renderConfig.view.includes("tiles") ? bakeTexture(128, 128, (u, v) => {
    const a = 0.48 + 0.23 * Math.cos(Math.PI * 2 * u) * Math.sin(Math.PI * 2 * v) + 0.12 * Math.cos(Math.PI * 4 * (u + v));
    return [a, a * 0.86, a * 0.75];
}) : null;
if (map) map.repeat = [32, 32];
const visible = new Mesh(geo, new MeshStandardMaterial({ color: 0x82766c, roughness: 0.68, map }));
const control = new Mesh(geo, new MeshStandardMaterial({ color: 0x82766c, roughness: 0.68, map, surfaceDetail: false }));
visible.position.x = -3.5;
control.position.x = 3.5;
if (renderConfig.view.includes("contact")) visible.groundContact = { depth: 0.6, color: new Color(0x503122), groundY: -0.75 };
scene.add(visible, control);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
