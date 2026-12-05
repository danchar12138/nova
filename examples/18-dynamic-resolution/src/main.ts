// Example 18: dynamic resolution. Three layers of an expensive transparent material cover the screen; every 600 frames its cost changes
// (light, heavy, medium). After a short calibration the example sets `renderer.frameBudget` to 1.6 times the GPU time of the light phase,
// and the renderer moves `renderScale` so the frame time stays at the budget while the heavy phase would otherwise miss it by 2x.
// The log shows one `DYN` line per 10 frames: phase, render scale, GPU milliseconds and the budget.
import {
    DirectionalLight, DoubleSide, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SlangMaterial, SphereGeometry,
    createSkyTexture, nativeService,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1, 6);
for (let i = 0; i < 5; i++) {
    const sphere = new Mesh(new SphereGeometry(0.6, 32, 16), new MeshStandardMaterial({ color: 0xd04040 + i * 0x101010 }));
    sphere.position.set(i - 2, 0.6, 0);
    scene.add(sphere);
}
const heavy = new SlangMaterial({ file: "heavy.slang", transparent: true, side: DoubleSide, params: { tint: [0.3, 0.8, 1, 1], loops: 300 } });
for (let i = 0; i < 3; i++) {
    const quad = new Mesh(new PlaneGeometry(14, 8), heavy);
    quad.position.set(0, 1, 4 - i * 0.01);
    scene.add(quad);
}
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(4, 6, 5);
sun.lookAt(0, 0, 0);
scene.add(sun);

(globalThis as any).renderer = renderer;
const WARMUP = 90, PHASE = 600, LOOPS = [300, 1200, 600];
const samples: number[] = [];
let lastFrame = 0, frame = 0, budget = 0;
renderer.setAnimationLoop(() => {
    frame++;
    const timing = nativeService("gpu.timing", {});
    if (frame < WARMUP) {
        // Calibration at full resolution: the median GPU time of the light phase.
        if (frame > 30 && (timing.frame as number) !== lastFrame && (timing.gpuMs as number) > 0) samples.push(timing.gpuMs as number);
        lastFrame = timing.frame as number;
    } else if (budget === 0) {
        samples.sort((a, b) => a - b);
        budget = 1.6 * samples[Math.floor(samples.length / 2)];
        renderer.frameBudget = budget;
        console.log(`DYN budget=${budget.toFixed(3)}`);
    }
    const phase = frame < WARMUP ? 0 : Math.floor((frame - WARMUP) / PHASE) % LOOPS.length;
    (heavy as any).params.loops = LOOPS[phase];
    renderer.render(scene, camera);
    if (frame % 10 === 0) {
        console.log(`DYN frame=${frame} phase=${phase} scale=${renderer.renderScale.toFixed(4)} gpuMs=${(timing.gpuMs as number).toFixed(3)} budget=${budget.toFixed(3)}`);
    }
});
