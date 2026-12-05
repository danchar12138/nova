// Example 09: SlangMaterial and sorted transparency. A hologram torus knot (custom Slang shader) stands between two panes of
// transparent glass in front of opaque spheres; all built only from the public API.
import {
    DirectionalLight, DoubleSide, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SlangMaterial, SphereGeometry,
    TorusGeometry, createSkyTexture,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.5, 7);
camera.lookAt(0, 0.8, 0);

const floor = new Mesh(new PlaneGeometry(30, 30), new MeshStandardMaterial({ color: 0x808080, roughness: 0.8 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

const colors = [0xd04040, 0x40a050, 0x4060d0];
colors.forEach((c, i) => {
    const sphere = new Mesh(new SphereGeometry(0.6, 32, 16), new MeshStandardMaterial({ color: c, roughness: 0.35 }));
    sphere.position.set((i - 1) * 2.2, 0.6, -1.5);
    scene.add(sphere);
});

const hologram = new Mesh(
    new TorusGeometry(0.7, 0.25, 96, 16),
    new SlangMaterial({ file: "hologram.slang", transparent: true, side: DoubleSide, params: { tint: [0.2, 0.8, 1.0, 1], scanSpeed: 3, scanDensity: 14 } }),
);
hologram.position.set(0, 1.3, 1);
scene.add(hologram);

for (const [x, z, color] of [[-1.1, 3, 0x88ccff], [1.1, 2.2, 0xffcc88]] as const) {
    const glass = new Mesh(new PlaneGeometry(2.2, 2.4), new MeshStandardMaterial({ color, roughness: 0.1, transparent: true, opacity: 0.35, side: DoubleSide }));
    glass.position.set(x, 1.2, z);
    scene.add(glass);
}

const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(4, 6, 5);
sun.lookAt(0, 0, 0);
scene.add(sun);

(globalThis as any).renderer = renderer;
renderer.setAnimationLoop((t) => {
    hologram.rotation.y = t / 1500;
    hologram.rotation.x = t / 2300;
    renderer.render(scene, camera);
});
