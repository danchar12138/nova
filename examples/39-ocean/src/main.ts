// Example 39: FFT ocean. Two spectrum cascades, foam, shore, caustics, sun glint and an underwater view. The camera drifts forward and, after
// frame 360, dives below the surface. Frame counter driven, so the same frames render every time.
import {
    Atmosphere, BoxGeometry, ConeGeometry, DirectionalLight, Mesh, MeshStandardMaterial, Ocean, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(16.5);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 100000);

const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 200;
scene.add(sun);
atmosphere.sun = sun;

// Sea floor, an island with a sandy beach, a pier and a buoy.
const sand = new MeshStandardMaterial({ color: 0xc8b98a, roughness: 0.95 });
const rock = new MeshStandardMaterial({ color: 0x6d675f, roughness: 0.9 });
const floor = new Mesh(new PlaneGeometry(8000, 8000), sand);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -14;
scene.add(floor);
const island = new Mesh(new SphereGeometry(40, 64, 32), sand);
island.scale.set(1.6, 0.34, 1.2);
island.position.set(-60, -2, -150);
island.castShadow = true;
island.receiveShadow = true;
scene.add(island);
const peak = new Mesh(new ConeGeometry(14, 22, 9), rock);
peak.position.set(-70, 8, -150);
peak.castShadow = true;
scene.add(peak);
const pier = new Mesh(new BoxGeometry(3, 0.4, 60), new MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.8 }));
pier.position.set(12, 1.2, -60);
pier.castShadow = true;
scene.add(pier);
for (let i = 0; i < 8; i++) {
    const post = new Mesh(new BoxGeometry(0.5, 6, 0.5), new MeshStandardMaterial({ color: 0x4a3322, roughness: 0.9 }));
    post.position.set(12 + (i % 2 ? 1.2 : -1.2), -1, -35 - i * 7);
    scene.add(post);
}

const ocean = renderer.effects.add(new Ocean());
(globalThis as any).ocean = ocean;
(globalThis as any).renderer = renderer;
renderer.setAnimationLoop(() => {
    const frame = Math.round(time.elapsed * 60);
    const u = Math.min(frame / 360, 1);
    if (frame < 360) {
        camera.position.set(4, 3.2 - 1.2 * u, 30 - 18 * u);
        camera.lookAt(-10, 1.2, -120);
    } else {
        const v = Math.min((frame - 360) / 120, 1);
        camera.position.set(4, 2 - 5.5 * v, 12);
        camera.lookAt(-6, -2 - 2 * v, -60);
    }
    renderer.render(scene, camera);
});
