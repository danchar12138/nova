// Example 32: the hybrid renderer (`mode=hybrid`). The raster pipeline draws the visibility buffer; ray tracing adds sun and light shadows,
// reflections, one bounce of diffuse global illumination and ReSTIR DI for a cloud of small lights and for emissive meshes. The noisy lighting
// is denoised with NVIDIA NRD (this example pins `"denoiser": "nrd"` in nova.json; the default "auto" uses DLSS ray reconstruction when
// DLSS runs). Needs DXR 1.1; on a GPU without it the renderer falls back to the raster pipeline.
import {
    BoxGeometry, DirectionalLight, LightCloud, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry,
    createSkyTexture, onFrame,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.5, 0.25, 0.4] });
scene.environmentIntensity = 0.25;
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 2.4, 7.5);
camera.lookAt(0, 1.0, 0);

const sun = new DirectionalLight(0xfff0dd, 1.2);
sun.position.set(5, 3, 4);
sun.castShadow = true;
scene.add(sun);

const floor = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ color: 0x40444a, roughness: 0.18, metalness: 0.0 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const wall = new Mesh(new BoxGeometry(14, 4, 0.3), new MeshStandardMaterial({ color: 0xb8b2a8, roughness: 0.7 }));
wall.position.set(0, 2, -3.2);
scene.add(wall);

[[-3, 0xd8a030, 0.15], [-1, 0xc04040, 0.35], [1, 0x4060d0, 0.55], [3, 0xe0e0e8, 0.08]].forEach(([x, color, roughness]) => {
    const ball = new Mesh(new SphereGeometry(0.8, 48, 24), new MeshStandardMaterial({ color: color as number, roughness: roughness as number, metalness: 1 }));
    ball.position.set(x as number, 0.8, 0);
    ball.castShadow = true;
    scene.add(ball);
});
const block = new Mesh(new BoxGeometry(1.2, 2.2, 1.2), new MeshStandardMaterial({ color: 0x70a070, roughness: 0.6 }));
block.position.set(-5, 1.1, -1);
block.castShadow = true;
scene.add(block);

// An emissive panel: its triangles are light sources for ReSTIR DI.
const panel = new Mesh(new BoxGeometry(3.2, 0.12, 0.6), new MeshStandardMaterial({ color: 0x000000, emissive: 0xffc890, emissiveIntensity: 30 }));
panel.position.set(0, 3.1, -2.6);
scene.add(panel);

// A cloud of small colored lights above the floor, ReSTIR picks the ones that matter for every pixel.
const cloud = new LightCloud(1500, { range: 2.5, radius: 0.04 });
let seed = 99;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
for (let i = 0; i < cloud.count; i++) {
    const hue = random();
    cloud.set(i, (random() - 0.5) * 16, 0.3 + random() * 1.6, (random() - 0.5) * 8, 2.4 * (0.4 + hue), 2.4 * (1.4 - hue), 2.4 * (0.4 + Math.abs(hue - 0.5)));
}
scene.add(cloud);

onFrame(() => {
    renderer.render(scene, camera);
});
