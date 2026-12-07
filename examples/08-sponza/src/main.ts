// Example 08 / bench scene B1: the Khronos Sponza atrium lit by a shadow-casting sun and a procedural sky.
// Run `nova fetch --bench` once to download the model. The camera flies down the nave; `renderer.info` shows the draw counts.
// `view=baseline` turns off the features added after the P4 baseline (AO, GI, SSR, ray traced shadows and reflections): the B1 benchmark
// of PLAN 11.2 (forward PBR, sun shadows, TAA at 1440p, >= 120 fps) measures that feature set; the default run uses everything.
import { DirectionalLight, GLTFLoader, PerspectiveCamera, Renderer, Scene, createSkyTexture, renderConfig } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.3, 0.8, 0.2] });
scene.environmentIntensity = 0.8;
renderer.toneMappingExposure = 3;   // the interior is lit by indirect light only (DDGI), which is dim next to the sun
scene.backgroundEnvironment = true;

const gltf = await new GLTFLoader().loadAsync("bench:sponza/Sponza.gltf");
gltf.scene.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
scene.add(gltf.scene);

const sun = new DirectionalLight(0xfff0dd, 6);
sun.position.set(6, 20, 4);
sun.lookAt(0, 0, 0);
sun.castShadow = true;
sun.shadow.distance = 60;
scene.add(sun);

if (renderConfig.view === "baseline") {
    renderer.ao.enabled = false;
    renderer.gi.enabled = false;
    renderer.ssr.enabled = false;
    renderer.rayTracedShadows = false;
    renderer.rayTracedReflections = false;
}

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 200);
(globalThis as any).renderer = renderer;
renderer.setAnimationLoop((t) => {
    const s = t / 1000 * 0.25;
    camera.position.set(Math.sin(s) * 9, 1.8 + 0.3 * Math.sin(s * 2), Math.cos(s * 0.7) * 0.8);
    camera.lookAt(-Math.sin(s) * 10, 2.2, 0);
    renderer.render(scene, camera);
});
