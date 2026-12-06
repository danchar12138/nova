// Example 41: GPU gas simulation. A campfire-like flame with smoke (left) and an explosion (right) in two 96^3 grids, ray marched with fire
// emission and sun-lit smoke. The explosion fires at frame 90 so the sequence is deterministic.
import { Atmosphere, DirectionalLight, GasSimulation, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(17.5);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 500);
camera.position.set(0, 3.2, 11);
camera.lookAt(0, 3.2, 0);
const ground = new Mesh(new PlaneGeometry(200, 200), new MeshStandardMaterial({ color: 0x555a45, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 60;
scene.add(sun);
atmosphere.sun = sun;

const flame = new GasSimulation({ name: "flame", position: [-3.5, 3.5, 0], size: 7, resolution: 96 });
flame.addEmitter({ position: [-3.5, 0.5, 0], radius: 0.75, smoke: 3, temperature: 1, fuel: 4 });
const blast = new GasSimulation({ name: "blast", position: [4, 3.5, 0], size: 7, resolution: 96 });
blast.dissipation = 0.15;
renderer.effects.add(flame);
renderer.effects.add(blast);
(globalThis as any).renderer = renderer;
let exploded = false;
renderer.setAnimationLoop(() => {
    const frame = Math.round(time.elapsed * 60);
    if (frame === 90 && !exploded) { exploded = true; blast.explode([4, 0.9, 0], 0.7, 0.3, 1); }
    renderer.render(scene, camera);
});
