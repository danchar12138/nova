// Benchmark B7 (PLAN section 11.1): environment. A procedural 16 km^2 island (terrain with level of detail and runtime albedo), forests, grass and rocks
// (instanced, wind), an FFT ocean around it, volumetric clouds and a day-night sky, in hybrid mode. The camera flies a loop over the island.
//   nova bench bench/scenes/b7-world runs=3 frames=900 windowed=1 mode=hybrid upscaler=dlss quality=quality   (target: >= 60 fps at 1440p DLSS quality, no stutter)
//   nova bench bench/scenes/b7-world frames=300 mode=hybrid view=notrace                                       (the plants outside the ray tracing structures)
import { legacySpecies, legacyStyle } from "../../../../tests/fixtures/vegetation";
import { Atmosphere, DirectionalLight, Ocean, PerspectiveCamera, Renderer, Scene, Terrain, Vegetation, Weather, onFrame, renderConfig, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
renderer.atmosphere = atmosphere;
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.5, 80000);
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 400;
scene.add(sun);
const terrain = new Terrain({ size: 4096, seed: 3 });
scene.add(terrain);
// `view=notrace`: the plants stay out of the ray tracing structures (the state before Q3, ADR 0031: the cost reference of the ray proxies).
const vegetation = new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain, seed: 5, traced: !renderConfig.view.includes("notrace") });
scene.add(vegetation);
renderer.effects.add(new Ocean());
const weather = new Weather(renderer, { atmosphere, sun, timeOfDay: 9, dayDuration: 240, precipitation: false });
weather.setWeather("partly");
vegetation.wind.speed = 6;

// Flight path: a loop of radius ~900 m around the island center at 30 to 60 m above the ground.
function pose(t: number): [number, number, number] {
    const a = t * 0.045;
    const r = 900 + 220 * Math.sin(a * 1.7);
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    return [x, Math.max(terrain.heightAt(x, z), 2) + 35 + 12 * Math.sin(a * 3.1), z];
}

onFrame(() => {
    const t = time.elapsed;
    const [x, y, z] = pose(t);
    const [lx, ly, lz] = pose(t + 2.2);
    camera.position.set(x, y, z);
    camera.lookAt(lx, ly - 12, lz);
    weather.update(time.delta, camera);
    terrain.update(camera);
    vegetation.update(camera, t);
    renderer.render(scene, camera);
});
