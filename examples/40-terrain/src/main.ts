// Example 40: terrain and vegetation. A 4 km island (level of detail chunks with runtime albedo, wind-swept forest, grass and rocks), the FFT ocean and
// volumetric clouds; the camera flies over the canopy. Frame counter driven, so the same frames render every time.
import { legacySpecies, legacyStyle } from "../../../tests/fixtures/vegetation";
import { Atmosphere, DirectionalLight, Ocean, PerspectiveCamera, Renderer, Scene, Terrain, Vegetation, VolumetricClouds, time } from "nova";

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
const vegetation = new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain });
scene.add(vegetation);
renderer.effects.add(new Ocean());
renderer.effects.add(new VolumetricClouds());
(globalThis as any).terrain = terrain;
(globalThis as any).vegetation = vegetation;
(globalThis as any).renderer = renderer;
renderer.setAnimationLoop(() => {
    const t = time.elapsed;
    const x = -300 + t * 12, z = 600 - t * 20;
    camera.position.set(x, terrain.heightAt(x, z) + 30, z);
    camera.lookAt(x + 300, terrain.heightAt(x, z) + 8, z - 800);
    terrain.update(camera);
    vegetation.update(camera, t);
    renderer.render(scene, camera);
});
