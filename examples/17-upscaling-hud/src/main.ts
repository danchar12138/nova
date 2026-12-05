// Example 17: upscaling and frame generation with a heads-up display. The scene is rendered below the output resolution and upscaled
// (`nova run examples/17-upscaling-hud upscaler=auto quality=balanced framegen=2x`: DLSS on RTX GPUs, FSR 3.1 elsewhere, the engine's
// own TAA otherwise). The HUD is drawn into a separate texture and given to the renderer as `renderer.ui`: the renderer composes it over
// the finished image and tells frame generation which pixels are interface, so the text stays sharp while the camera moves quickly.
import {
    Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, TextureUsage,
    createComputePipeline, createSkyTexture, createTexture, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 200);

const floor = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ color: new Color(0x6b7a5a), roughness: 0.9 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const ball = new SphereGeometry(0.6, 48, 24);
for (let i = 0; i < 24; i++) {
    const angle = (i / 24) * Math.PI * 2;
    const mesh = new Mesh(ball, new MeshStandardMaterial({ color: new Color().setHSL(i / 24, 0.6, 0.55), metalness: i % 2 ? 0.9 : 0.1, roughness: 0.35 }));
    mesh.position.set(Math.cos(angle) * 6, 0.6 + (i % 3) * 0.5, Math.sin(angle) * 6);
    scene.add(mesh);
}
const sun = new DirectionalLight(0xfff2dd, 3);
sun.position.set(-6, 9, 5);
sun.lookAt(0, 0, 0);
scene.add(sun);

// The HUD texture: output size, sRGB colours, straight alpha.
const hud = createTexture({ width: renderer.width, height: renderer.height, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "hud" });
const hudPipeline = createComputePipeline({ file: "hud.slang" });
renderer.ui = hud;

(globalThis as any).renderer = renderer;
let frame = 0;
renderer.setAnimationLoop(() => {
    // The camera circles the scene quickly (a stress test for ghosting around the HUD).
    const a = time.elapsed * 1.2;
    camera.position.set(Math.cos(a) * 11, 3 + Math.sin(a * 0.7), Math.sin(a) * 11);
    camera.lookAt(0, 0.8, 0);
    hudPipeline.dispatchThreads({ output: hud.uav, size: [hud.width, hud.height], frame: frame++ % 10000 }, [hud.width, hud.height]);
    renderer.render(scene, camera);
});
