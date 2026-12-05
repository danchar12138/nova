// Example 16: a custom render pass written with the public API only. The built-in Renderer draws the scene (with `present: false`); then a
// user RenderGraph runs shaders/grade.slang on the renderer's output image and presents the result. Nothing here is privileged:
// the built-in pipeline itself is made of the same RenderGraph, ComputePipeline and Texture objects (see lib/nova/render).
import {
    Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, RenderGraph, Renderer, Scene, SphereGeometry, TextureUsage, TorusKnotGeometry,
    createComputePipeline, createSkyTexture, createTexture, onFrame, time,
} from "nova";

const renderer = new Renderer({ present: false });
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.6, 6);
camera.lookAt(0, 0.9, 0);

const floor = new Mesh(new PlaneGeometry(30, 30), new MeshStandardMaterial({ color: 0x777777, roughness: 0.8 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const knot = new Mesh(new TorusKnotGeometry(0.8, 0.28, 200, 32), new MeshStandardMaterial({ color: new Color(0.9, 0.35, 0.25), roughness: 0.3, metalness: 0.2 }));
knot.position.y = 1.3;
scene.add(knot);
const ball = new Mesh(new SphereGeometry(0.5, 48, 24), new MeshStandardMaterial({ color: 0x4488cc, roughness: 0.2 }));
ball.position.set(-2.2, 0.5, 0.5);
scene.add(ball);
const sun = new DirectionalLight(0xfff0dd, 3);
sun.position.set(3, 5, 4);
scene.add(sun);

const graded = createTexture({ width: renderer.width, height: renderer.height, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "graded" });
const grade = createComputePipeline({ file: "grade.slang", name: "grade" });
const post = new RenderGraph()
    .compute("grade", grade, () => ({ input: renderer.outputTexture, output: graded.uav, size: [graded.width, graded.height], time: time.elapsed, strength: 1 }), {
        threads: [graded.width, graded.height],
    })
    .present(graded);

onFrame(() => {
    knot.rotation.y = time.elapsed * 0.5;
    renderer.render(scene, camera);
    post.execute();
});
