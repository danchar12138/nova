import { ACES2ToneMapping, AmbientLight, BoxGeometry, CinemaSequence, ColorGrade, DirectionalLight, Mesh, MeshStandardMaterial,
    PerspectiveCamera, Renderer, Scene, SphereGeometry, renderConfig } from "nova";

const renderer = new Renderer(), scene = new Scene();
const camera = new PerspectiveCamera(46, renderer.width / renderer.height, 0.04, 60);
const shot = new CinemaSequence([
    { seconds: 0, position: [-1.2, 1.3, 4.5], target: [0, 0.55, -0.6], fov: 43 },
    { seconds: 1, position: [1.7, 1.1, 3.9], target: [0, 0.65, -0.6], fov: 46 },
]);
const pinhole = renderConfig.view === "pinhole" || renderConfig.view === "reference";
const seconds = CinemaSequence.requestedTime ?? 0.5;
shot.apply(camera, seconds);
if (renderer.mode === "reference") {
    Object.assign(renderer.physicalCamera, { focalLength: 48, aperture: 1.8, focusDistance: 5, shutter: 1 / 24, iso: 50 });
    if (renderConfig.view === "reference") renderer.physicalExposure = true;
    else shot.lens(renderer, camera, seconds, { depthOfField: !pinhole, motionBlur: !pinhole });
}
renderer.toneMapping = ACES2ToneMapping;
renderer.toneMappingExposure = 0.11;
const grade = renderer.post.get<ColorGrade>("color-grade")!;
grade.enabled = true;
grade.contrast = 1.07;
grade.saturation = 0.94;
const light = new DirectionalLight(0xffecda, 3.3);
light.position.set(-3, 7, 4);
const fill = new AmbientLight(0xcbd8ef, 0.43);
scene.add(light, fill);
function box(x: number, y: number, z: number, w: number, h: number, d: number, color: number): void {
    const item = new Mesh(new BoxGeometry(w, h, d), new MeshStandardMaterial({ color, roughness: 0.8 }));
    item.position.set(x, y, z);
    scene.add(item);
}
box(0, -0.15, -2, 15, 0.3, 18, 0x686868);
box(0, 2, -6, 12, 4, 0.20, 0x647a83);
box(0, 0.14, -0.7, 2.3, 0.28, 1.6, 0x6d5448);
for (const [x, z, color, metallic] of [[-0.49, -0.55, 0xb26a29, 0.78], [0.51, -0.8, 0x52939a, 0.17], [-1.2, 2.4, 0x816249, 0.3]] as const) {
    const item = new Mesh(new SphereGeometry(0.44, 48, 24), new MeshStandardMaterial({ color, metalness: metallic, roughness: 0.25 }));
    item.position.set(x, 0.72, z);
    scene.add(item);
}
for (let i = -5; i <= 5; i++) box(i * 0.85, 1.3, -5.7, 0.08, 2.6, 0.12, 0x344349);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
