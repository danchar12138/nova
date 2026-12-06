// Example 42: destruction. Walls fractured in advance into Voronoi pieces (convex hulls simulated by Jolt); a heavy ball hits the first wall, the
// second one is shattered by a script call. Deterministic: the ball is launched at frame 30.
import {
    Atmosphere, BoxGeometry, DirectionalLight, Destructible, Mesh, MeshStandardMaterial, PerspectiveCamera, Physics, PlaneGeometry, Renderer, Scene, SphereGeometry, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(15);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 500);
camera.position.set(7, 3.2, 10);
camera.lookAt(0, 1.4, 0);
const physics = new Physics({ gravity: [0, -9.81, 0] });
const ground = new Mesh(new PlaneGeometry(200, 200), new MeshStandardMaterial({ color: 0x5a6048, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
physics.addBody({ shape: "box", halfExtents: [100, 0.5, 100], motion: "static", position: [0, -0.5, 0] });
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 40;
scene.add(sun);
atmosphere.sun = sun;

const concrete = new MeshStandardMaterial({ color: 0x9d9a93, roughness: 0.85 });
const brick = new MeshStandardMaterial({ color: 0x9a5038, roughness: 0.8 });
const wallA = new Destructible({ physics, parent: scene, halfExtents: [2.2, 1.5, 0.25], position: [-2.4, 1.5, 0], material: concrete, pieces: 40, seed: 4, breakSpeed: 4, focus: [-2.4, 1.6, 0.3] });
const wallB = new Destructible({ physics, parent: scene, halfExtents: [2.2, 1.5, 0.25], position: [2.4, 1.5, 0], material: brick, pieces: 40, seed: 9 });
const ball = new Mesh(new SphereGeometry(0.45, 32, 16), new MeshStandardMaterial({ color: 0x303236, roughness: 0.3, metalness: 0.8 }));
ball.position.set(-2.4, 1.7, 6);
ball.castShadow = true;
scene.add(ball);
const ballBody = physics.addBody({ shape: "sphere", radius: 0.45, position: [-2.4, 1.7, 6], object: ball, density: 7800, continuous: true, restitution: 0.2 });
(globalThis as any).wallA = wallA;
(globalThis as any).renderer = renderer;
let launched = false, shattered = false;
renderer.setAnimationLoop(() => {
    const frame = Math.round(time.elapsed * 60);
    if (frame >= 30 && !launched) { launched = true; ballBody.setVelocity([0, 1.2, -16]); }
    if (frame >= 60 && !shattered) { shattered = true; wallB.shatter([2.4, 1.8, 0.4], 7); }
    renderer.render(scene, camera);
});
void BoxGeometry;
