// Example 31: virtualized geometry. Three procedural meshes (a terrain patch of 1.5 M triangles, a rock of 400 k, a torus knot of 400 k) are baked into
// cluster hierarchies once (cached under .nova/) and drawn through the cluster traversal + mesh shader raster path: every cluster is picked at the
// level whose simplification error is below one pixel, and finer pages stream in as the camera approaches. The scene is a fixed fly-in, so the
// golden image does not depend on timing: the capture waits until the streaming has settled.
import { DirectionalLight, Matrix4, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, VirtualGeometry, VirtualMesh, createSkyTexture } from "nova";

const renderer = new Renderer();
renderer.virtualGeometry.settings.blocking = true;   // deterministic: every requested page is in memory a few frames later
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const geometry = VirtualGeometry.bake(".nova/vg/example31.nvg", [
    { kind: "terrain", seed: 3, triangles: 1_500_000 },
    { kind: "rock", seed: 5, triangles: 400_000 },
    { kind: "knot", seed: 7, triangles: 400_000 },
]);
console.log(`container: ${geometry.meshCount} meshes, ${geometry.pageCount} pages, ${(geometry.triangles / 1e6).toFixed(2)} M triangles, ${(geometry.fileBytes / 1e6).toFixed(1)} MB`);

const ground = new VirtualMesh(geometry, 0, new MeshStandardMaterial({ color: 0x7c8a55, roughness: 0.9 }));
ground.scale.set(40, 8, 40);
scene.add(ground);

const rocks = new VirtualMesh(geometry, 1, new MeshStandardMaterial({ color: 0x8a8378, roughness: 0.85 }), 24);
const knots = new VirtualMesh(geometry, 2, new MeshStandardMaterial({ color: 0xc9a24a, roughness: 0.3, metalness: 1 }), 6);
const m = new Matrix4();
for (let i = 0; i < 24; i++) {
    const a = i * 2.399, r = 4 + i * 0.9;
    m.makeRotationY(i).setPosition(Math.cos(a) * r, 0.2, Math.sin(a) * r - 4);
    rocks.setMatrixAt(i, m);
}
for (let i = 0; i < 6; i++) {
    m.makeScale(0.6, 0.6, 0.6).setPosition(-6 + i * 2.4, 1.4, -6);
    knots.setMatrixAt(i, m);
}
scene.add(rocks, knots);

const sun = new DirectionalLight(0xfff2dd, 3.5);
sun.position.set(30, 50, 20);
scene.add(sun);

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 500);
let frame = 0;
renderer.setAnimationLoop(() => {
    const t = Math.min(frame, 240) / 240;
    camera.position.set(6 - 14 * t, 5.5 - 3.6 * t, 16 - 10 * t);
    camera.lookAt(-4 * t, 0.6, -4);
    renderer.render(scene, camera);
    if (frame % 30 === 0) console.log(`frame ${frame}`, JSON.stringify(renderer.virtualGeometry.stats));
    frame++;
});
