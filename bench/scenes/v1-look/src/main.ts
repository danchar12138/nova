// Deliberate defects: identical cone trees and an orthographic close-up of an unbroken repeating floor.
import {
    AmbientLight, Atmosphere, bakeTexture, ConeGeometry, CylinderGeometry, DirectionalLight, Mesh, MeshStandardMaterial,
    OrthographicCamera, PerspectiveCamera, PlaneGeometry, Renderer, Scene, renderConfig,
} from "nova";

const renderer = new Renderer();
renderer.ao.enabled = true;
const scene = new Scene();
const sky = new Atmosphere();
const view = renderConfig.view;
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 65;
sun.shadow.mapSize.set(1024, 1024);
sky.sun = sun;
sky.setSunElevation(view === "high-sun" ? 72 : view === "backlit" ? 15 : 37, view === "backlit" ? 0 : 125);
renderer.atmosphere = sky;
scene.add(sun, new AmbientLight(0xffffff, 0.35));

const tex = bakeTexture(64, 64, (u, v) => {
    const a = 0.48 + 0.16 * Math.cos(6.283 * u) * Math.sin(6.283 * v) + 0.13 * Math.cos(12.566 * (u + v));
    return [a * 0.99, a * 0.86, a * 0.67];
});
tex.repeat = [32, 32];
const floor = new Mesh(new PlaneGeometry(96, 96), new MeshStandardMaterial({ map: tex, roughness: 0.88, surfaceDetail: false }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);

const crown = new ConeGeometry(0.92, 2.8, 12);
const trunk = new CylinderGeometry(0.1, 0.14, 1.4, 8);
const leaves = new MeshStandardMaterial({ color: 0x3a713d, roughness: 0.65 });
const wood = new MeshStandardMaterial({ color: 0x584133, roughness: 0.9 });
for (let z = -25; z <= 1; z += 4.5) {
    for (let x = -11; x <= 13; x += 4) {
        if (x > -2 && x < 4) continue;
        const a = new Mesh(crown, leaves), b = new Mesh(trunk, wood);
        a.position.set(x, 2.42, z);
        b.position.set(x, 0.7, z);
        a.castShadow = b.castShadow = true;
        a.receiveShadow = b.receiveShadow = true;
        scene.add(a, b);
    }
}

const aspect = renderer.width / renderer.height;
const camera = new PerspectiveCamera(55, aspect, 0.1, 250);
camera.position.set(0, 1.65, 7);
camera.lookAt(0, 1.6, -12);
if (view === "hill") {
    camera.position.set(16, 7, 12);
    camera.lookAt(0, 0.8, -8);
} else if (view === "wide") {
    camera.position.set(24, 23, 30);
    camera.lookAt(0, 0, -10);
} else if (view === "eye") {
    camera.position.set(1.4, 1.65, 3.5);
    camera.lookAt(-2, 1.65, -15);
}
const tileCamera = new OrthographicCamera(-7.5 * aspect, 7.5 * aspect, 7.5, -7.5, 0.1, 100);
tileCamera.position.set(0, 18, 22);
tileCamera.up.set(0, 0, -1);
tileCamera.lookAt(0, 0, 22);
renderer.setAnimationLoop(() => renderer.render(scene, view === "tiles" ? tileCamera : camera));
