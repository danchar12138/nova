// Example 25: the post processing stack (PLAN P7-6). The built-in effects live in `renderer.post` (on the anti-aliased HDR image, before tone
// mapping) and are all off by default; this example turns every one of them on with moderate values: motion blur (the spinning knot, from
// the motion vectors and the shutter time), depth of field (physical camera: 200 mm, f/1.2, focus on the knot), bloom, lens flare (from the
// bright lamps and the sun), chromatic aberration, vignette, film grain (seeded by the frame number) and color grading (an OpenColorIO
// style chain: a .cube LUT, a CDL and contrast, applied to linear HDR through a log shaper). The camera is static, so the image only
// changes through the knot and the grain. Add your own effect with `renderer.post.add(new MyEffect())` (see docs/architecture/post.md).
import {
    Bloom, ChromaticAberration, Color, ColorGrade, DepthOfField, DirectionalLight, FilmGrain, LensFlare, Mesh, MeshStandardMaterial, MotionBlur,
    PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, TorusKnotGeometry, Vignette, createSkyTexture, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
// A sky whose sun sits in front of the camera, so the lens flare has something to work with.
scene.environment = createSkyTexture({ sunDirection: [0.45, 0.32, -1], sunIntensity: 60 });
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 200);
camera.position.set(0, 1.6, 7);
camera.lookAt(0, 1.0, 0);

const floor = new Mesh(new PlaneGeometry(80, 80), new MeshStandardMaterial({ color: 0x8a8a84, roughness: 0.6 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

// The spinning knot is the focus target and the moving object.
const knot = new Mesh(new TorusKnotGeometry(0.8, 0.26, 200, 32), new MeshStandardMaterial({ color: new Color(0.9, 0.35, 0.25), roughness: 0.3, metalness: 0.2 }));
knot.position.set(0, 1.3, 0);
scene.add(knot);

// Spheres in front of the focus plane and far behind it.
const ball = new SphereGeometry(0.5, 48, 24);
const colors = [0x4488cc, 0xddcc55, 0x66bb77, 0xcc6699, 0xeeeeee];
const spots: Array<[number, number]> = [[-2.4, 4.2], [2.2, 4.8], [-3.2, -5], [3.4, -8], [-1.2, -14], [1.6, -20]];
spots.forEach(([x, z], i) => {
    const m = new Mesh(ball, new MeshStandardMaterial({ color: colors[i % colors.length]!, roughness: 0.25, metalness: i % 2 === 0 ? 0.8 : 0 }));
    m.position.set(x, 0.5, z);
    scene.add(m);
});

// Bright lamps (emissive, far above diffuse white): they bloom and produce lens flare.
const lampMaterial = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(1, 0.8, 0.5), emissiveIntensity: 120 });
const lampGeometry = new SphereGeometry(0.12, 16, 12);
for (const [x, y, z] of [[2.8, 3.0, -3], [-3.6, 2.2, -7], [0.8, 4.0, -12]] as const) {
    const lamp = new Mesh(lampGeometry, lampMaterial);
    lamp.position.set(x, y, z);
    scene.add(lamp);
}
const sun = new DirectionalLight(0xfff0dd, 3);
sun.position.set(-4, 6, 5);
scene.add(sun);

// Physical camera: 200 mm at f/1.2 focused on the knot (distance from the camera: about 7.1 m); a 1/30 s shutter blurs by the full motion of a 60 Hz frame.
Object.assign(renderer.physicalCamera, { focalLength: 200, aperture: 1.2, shutter: 1 / 30, iso: 100, focusDistance: 7.1 });

// Every effect is found by name in the stack, typed with its class.
const effect = <T extends object>(name: string): T => renderer.post.get(name) as unknown as T;
const on = <T extends { enabled: boolean }>(name: string, settings: Partial<T> = {}): T => {
    const e = effect<T>(name);
    Object.assign(e, settings, { enabled: true });
    return e;
};
on<MotionBlur>("motion-blur", { intensity: 1 });
on<DepthOfField>("depth-of-field", { blades: 7, bladeRotation: 10 });
on<Bloom>("bloom", { intensity: 0.06, radius: 0.7 });
on<LensFlare>("lens-flare", { intensity: 0.1, threshold: 6 });
on<ChromaticAberration>("chromatic-aberration", { strength: 2.5 });
on<Vignette>("vignette", { style: "natural", intensity: 0.7 });
on<FilmGrain>("film-grain", { intensity: 0.1, size: 1.3 });
const grade = on<ColorGrade>("color-grade", { saturation: 1.05 });
grade.loadOcio("grade/look.ocio");   // or grade.loadCube("grade/teal-orange.cube") for the LUT alone
for (const warning of grade.warnings) console.log("color grade:", warning);

renderer.setAnimationLoop(() => {
    knot.rotation.y = time.elapsed * 5;
    knot.rotation.x = time.elapsed * 3;
    renderer.render(scene, camera);
});
