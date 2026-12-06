import { Atmosphere, DirectionalLight, Ocean, PerspectiveCamera, Renderer, Scene, Terrain, VolumetricClouds, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(16);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.5, 60000);
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 600;
scene.add(sun);
atmosphere.sun = sun;
const terrain = new Terrain({ size: 4096, seed: 3 });
scene.add(terrain);
renderer.effects.add(new Ocean());
renderer.effects.add(new VolumetricClouds());
(globalThis as any).terrain = terrain;
(globalThis as any).renderer = renderer;
renderer.setAnimationLoop(() => {
    const t = time.elapsed;
    const x = -300 + t * 12, z = 600 - t * 20;
    camera.position.set(x, terrain.heightAt(x, z) + 40, z);
    camera.lookAt(x + 300, terrain.heightAt(x + 300, z - 800) + 20, z - 800);
    terrain.update(camera);
    renderer.render(scene, camera);
});
