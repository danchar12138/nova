// Example 33: only ray traced reflections on the raster renderer. Every ray traced feature can be switched on by itself: here shadows come from
// the shadow maps, the diffuse light from the sky, and the ray tracer is used only where nothing else can show the real scene in a mirror:
// reflections of smooth surfaces (the glossy floor and the metal spheres show each other and the buildings).
import { BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, createSkyTexture, onFrame } from "nova";

const renderer = new Renderer();
renderer.rayTracedReflections = true;
renderer.rayTracedShadows = false;
renderer.gi.enabled = false;
renderer.ssr.enabled = false;
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.5, 0.5, 0.4] });
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 2.2, 7);
camera.lookAt(0, 0.9, 0);
const sun = new DirectionalLight(0xfff4e0, 3);
sun.position.set(4, 7, 5);
sun.castShadow = true;
scene.add(sun);

const floor = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ color: 0x303338, roughness: 0.05, metalness: 0.2 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);
[[-2.4, 0xd8a030], [0, 0xc8c8d0], [2.4, 0x3060d0]].forEach(([x, color]) => {
    const ball = new Mesh(new SphereGeometry(0.9, 48, 24), new MeshStandardMaterial({ color: color as number, roughness: 0.05, metalness: 1 }));
    ball.position.set(x as number, 0.9, 0);
    ball.castShadow = true;
    scene.add(ball);
});
[[-4.5, 0xc04040, 2.6], [4.5, 0x40a060, 3.4]].forEach(([x, color, h]) => {
    const tower = new Mesh(new BoxGeometry(1.4, h as number, 1.4), new MeshStandardMaterial({ color: color as number, roughness: 0.6 }));
    tower.position.set(x as number, (h as number) / 2, -2);
    tower.castShadow = true;
    scene.add(tower);
});

onFrame(() => {
    renderer.render(scene, camera);
});
