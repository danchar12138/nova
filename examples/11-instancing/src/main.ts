// Example 11: 6,400 instanced boxes forming a rippling field. One InstancedMesh is one draw call; the GPU culls instances that are
// outside the camera frustum. The ripple is computed on the CPU each frame (the matrices are re-uploaded because they change).
import { AmbientLight, DirectionalLight, InstancedMesh, Matrix4, MeshStandardMaterial, BoxGeometry, PerspectiveCamera, Renderer, Scene, createSkyTexture, onFrame, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 400);
camera.position.set(0, 22, 46);
camera.lookAt(0, 0, 0);

const side = 80;
const field = new InstancedMesh(new BoxGeometry(0.7, 1, 0.7), new MeshStandardMaterial({ color: 0x66aaff, roughness: 0.5 }), side * side);
scene.add(field);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-20, 40, 30);
scene.add(sun, new AmbientLight(0xffffff, 0.2));

const m = new Matrix4();
function ripple(t: number): void {
    let i = 0;
    for (let x = 0; x < side; x++) {
        for (let z = 0; z < side; z++) {
            const px = x - side / 2, pz = z - side / 2;
            const h = 1 + 1.5 * (Math.sin(Math.hypot(px, pz) * 0.45 - t * 2) * 0.5 + 0.5);
            m.makeScale(1, h, 1).setPosition(px, h / 2, pz);
            field.setMatrixAt(i++, m);
        }
    }
    field.instanceMatrixNeedsUpdate = true;
}
ripple(0);
onFrame(() => {
    ripple(time.elapsed);
    renderer.render(scene, camera);
});
