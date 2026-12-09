// Quality suite Q-Skin (docs/roadmap-quality.md, Q4 and Q5): a procedural head with subsurface skin, eyes with a refracting cornea and wet edge,
// and strand hair, shot from several cameras with `view=<name>`:
//   face     frontal three quarter close-up: skin under a low sun (the terminator and the shadow edges show the subsurface scattering), eyes, brows, mouth
//   eye      macro of the left eye: iris seen through the cornea, the caustic on the iris, the tear meniscus and the lid margin
//   hair     the hair from behind and above: R, TT and TRT highlights, self shadowing, the multiple scattering of the dense hair
//   profile  the ear and cheek from the side against the sun: light travelling through the thin ear
// Everything is code generated and deterministic (the hair is settled once at start and not simulated afterwards). References:
// bench/reference/q-skin-<view>.png (reference tracer, 16384 spp), made by tools/nova_tools/quality_suite.py --scene skin --make-reference.
// View flags (after a dash): `live` no accumulation (temporal stability), `nosss` skin without the subsurface, `bN` path tracer bounces, `noskintrace` blur instead of traced skin and eyes, `nohtrace` analytic instead of traced hair (raster, hybrid), `htN` frames of the hair accumulation, `nobudget` every traced pixel every frame (the default), `bgN` budget of N ms for the resolve pass (`bg0` selects 5 ms), `pfN` at most 1 / N of the traced blocks per frame.
import {
    ACESFilmicToneMapping, DirectionalLight, EyeMaterial, Hair, HairMaterial, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, SkinMaterial, createEyeballGeometry, createHumanoid,
    createIrisTexture, createPoreNormalMap, createSkyTexture, createTearMeniscus, renderConfig, sdf, sdfToGeometry, HEAD_CENTER, HEAD_RADII,
} from "nova";
import type { Sdf } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["eye", "hair", "profile"].includes(viewName!) ? viewName! : "face";
renderer.ao.radius = 0.04;                 // a head is centimetres: the default radius (1.5 m) would not see the lid gaps and the nostrils
renderer.hairTracing.skin = true;          // raster and hybrid: the skin and the eyes take the camera path of the path tracer (random walk through the skin), accumulated over frames (ADR 0029, round 4)
renderer.hairTracing.frames = 128;
for (const f of flags) {
    if (f === "live") renderer.pt.accumulate = false;
    else if (f === "noskintrace") renderer.hairTracing.skin = false;
    else if (f === "nohtrace") renderer.hairTracing.enabled = false;
    else if (/^ht\d+$/.test(f)) renderer.hairTracing.frames = Number(f.slice(2));
    else if (f === "nobudget") renderer.hairTracing.budgetMs = -1;
    else if (/^bg\d+$/.test(f)) renderer.hairTracing.budgetMs = Number(f.slice(2));
    else if (/^pf\d+$/.test(f)) renderer.hairTracing.maxPixelFraction = 1 / Number(f.slice(2));
    else if (f === "nosss") renderer.subsurface.enabled = false;
    else if (/^ar\d+$/.test(f)) renderer.ao.radius = Number(f.slice(2)) / 1000;
    else if (/^sc\d+$/.test(f)) renderer.subsurface.scale = Number(f.slice(2)) / 100;
    else if (/^b\d+$/.test(f)) { renderer.pt.bounces = Number(f.slice(1)); renderer.reference.maxBounces = Number(f.slice(1)); }
}

// ---- the head: one closed SDF mesh (the path tracers walk through its volume), in head space (origin = the center of the cranium, +y up, +z the face) ----
const E = sdf.ellipsoid, T = sdf.translate;
const eyeAt = (x: number): [number, number, number] => [x * 0.034, 0.028, 0.0775];
function headSdf(): Sdf {
    let h: Sdf = E(HEAD_RADII[0], HEAD_RADII[1], HEAD_RADII[2]);
    h = sdf.smoothUnion(h, T(E(0.068, 0.056, 0.068), 0, -0.08, 0.03), 0.035);                        // jaw and chin
    for (const x of [-1, 1]) {
        h = sdf.smoothUnion(h, T(sdf.sphere(0.028), x * 0.05, -0.012, 0.058), 0.03);                // cheek bones
        h = sdf.smoothUnion(h, T(E(0.007, 0.03, 0.018), x * 0.0875, -0.002, -0.006), 0.01);           // ears
        h = sdf.smoothUnion(h, T(sdf.sphere(0.0095), x * 0.0115, -0.0275, 0.1), 0.008);               // nostril wings
    }
    h = sdf.smoothUnion(h, T(E(0.0085, 0.032, 0.02), 0, 0.004, 0.092), 0.012);                       // nose bridge
    h = sdf.smoothUnion(h, T(sdf.sphere(0.0125), 0, -0.0245, 0.112), 0.01);                          // nose tip
    h = sdf.smoothUnion(h, T(E(0.04, 0.005, 0.012), 0, 0.048, 0.092), 0.015);                          // brow ridge
    h = sdf.smoothUnion(h, T(E(0.02, 0.0075, 0.012), 0, -0.056, 0.0885), 0.006);                     // upper lip
    h = sdf.smoothUnion(h, T(E(0.018, 0.0085, 0.012), 0, -0.068, 0.0865), 0.006);                    // lower lip
    h = sdf.smoothUnion(h, sdf.capsule(0, -0.1, -0.012, 0, -0.2, -0.016, 0.045), 0.04);             // neck
    h = sdf.smoothSubtract(h, T(E(0.0185, 0.0012, 0.03), 0, -0.0615, 0.1), 0.0015);                  // the closed mouth
    for (const x of [-1, 1]) {
        const [ex, ey, ez] = eyeAt(x);
        h = sdf.subtract(h, T(sdf.sphere(0.01262), ex, ey, ez));                                      // the socket the eyeball sits in
        h = sdf.smoothSubtract(h, T(E(0.0125, 0.0068, 0.02), ex, ey, ez + 0.012), 0.0035);           // the opening between the lids
    }
    return h;
}
const skin = new SkinMaterial({ detailNormalMap: createPoreNormalMap(256, 0.5), detailNormalScale: 0.5, detailNormalTiling: 90 });
if (flags.includes("noskin")) skin.subsurfaceWeight = 0;
if (flags.includes("nospec")) { skin.coatWeight = 0; skin.specularWeight = 0; }   // diagnostics: skin without any specular lobe
if (flags.includes("nocoat")) skin.coatWeight = 0;                // diagnostics: skin without the oily coat layer
const head = new Mesh(sdfToGeometry(headSdf(), { min: [-0.12, -0.24, -0.1], max: [0.12, 0.13, 0.14], resolution: 240 }), skin);
head.position.set(HEAD_CENTER[0], HEAD_CENTER[1], HEAD_CENTER[2]);
head.castShadow = head.receiveShadow = true;
scene.add(head);

// eyes with the iris seen through the cornea, and a tear meniscus along the lids
const irisMap = createIrisTexture(0x4a7a9a, 512);
for (const x of [-1, 1]) {
    const eye = new Mesh(createEyeballGeometry(0.0125), new EyeMaterial({ baseColorMap: irisMap }));
    const [ex, ey, ez] = eyeAt(x);
    eye.position.set(HEAD_CENTER[0] + ex, HEAD_CENTER[1] + ey, HEAD_CENTER[2] + ez);
    eye.rotation.y = -x * 0.06;                  // a slight convergence
    eye.castShadow = eye.receiveShadow = true;
    scene.add(eye);
    const tear = createTearMeniscus({ eyeRadius: 0.0125, halfWidth: 0.0122, halfHeight: 0.0066 });
    tear.position.set(HEAD_CENTER[0] + ex, HEAD_CENTER[1] + ey, HEAD_CENTER[2] + ez);
    tear.rotation.y = eye.rotation.y;
    scene.add(tear);
}

// hair: the engine's strand hair on a (hidden) humanoid head, settled once; and a dark cap under it so the scalp does not show through
const hero = createHumanoid({ eyes: false });
for (const m of hero.meshes) m.visible = false;
scene.add(hero.root);
hero.animator.update(0);
hero.update();
const hair = new Hair(hero, { style: "bob", color: 0x5a3a24, strands: 9000, seed: 11, sweepBack: 1, material: new HairMaterial({ baseColor: 0x6a4428 }) });
hair.autoLod = false;
for (let i = 0; i < 90; i++) hair.update(1 / 60);
for (const m of hair.meshes) m.updateInterval = 1;
const capShape = sdf.intersect(
    sdf.shell(T(E(HEAD_RADII[0] + 0.0012, HEAD_RADII[1] + 0.0012, HEAD_RADII[2] + 0.0012), 0, 0, 0), 0.0008),
    T(sdf.plane(0), 0, 0.02, 0),
    sdf.subtract(sdf.sphere(1), T(sdf.box(0.2, 0.04, 0.07), 0, 0.02, 0.1)),
);
const cap = new Mesh(sdfToGeometry(capShape, { min: [-0.1, -0.12, -0.12], max: [0.1, 0.13, 0.12], resolution: 200 }), new MeshStandardMaterial({ color: 0x2a1a10, roughness: 0.7 }));
cap.position.set(HEAD_CENTER[0], HEAD_CENTER[1], HEAD_CENTER[2]);
cap.castShadow = cap.receiveShadow = true;
scene.add(cap);

// light: a low sun from the upper left, the sky, one exposure for all views
const sunDir: [number, number, number] = [-0.62, 0.5, 0.6];
const sl = Math.hypot(...sunDir);
const sunUnit = (view === "profile" ? [-0.6, 0.25, -0.75] : sunDir.map((c) => c / sl)) as [number, number, number];   // profile: from behind the head, light enters the ear from the back
{ const n = Math.hypot(...sunUnit); sunUnit[0] /= n; sunUnit[1] /= n; sunUnit[2] /= n; }
scene.environment = createSkyTexture({ sunDirection: sunUnit });
scene.backgroundEnvironment = true;
const sun = new DirectionalLight(0xfff0dd, 4);
sun.position.set(HEAD_CENTER[0] + sunUnit[0] * 5, HEAD_CENTER[1] + sunUnit[1] * 5, HEAD_CENTER[2] + sunUnit[2] * 5);
sun.target.position.set(HEAD_CENTER[0], HEAD_CENTER[1], HEAD_CENTER[2]);
scene.add(sun.target);
sun.castShadow = true;
sun.shadow.distance = 6;
scene.add(sun);
if (flags.includes("nosun")) sun.intensity = 0;                  // diagnostics: sky only
if (flags.includes("nosky")) scene.environmentIntensity = 0;     // diagnostics: sun only
renderer.toneMappingExposure = 1.4;
renderer.toneMapping = ACESFilmicToneMapping;   // the references were made with the Hill fit; pinned so the comparison measures the lighting model, not the default tone mapper (ADR 0034)

const camera = new PerspectiveCamera(view === "eye" ? 18 : 28, renderer.width / renderer.height, 0.02, 50);
const [cx, cy, cz] = HEAD_CENTER;
if (view === "face") {
    camera.position.set(cx + 0.13, cy - 0.01, cz + 0.52);
    camera.lookAt(cx + 0.0, cy - 0.015, cz + 0.07);
} else if (view === "eye") {
    camera.position.set(cx + 0.1, cy + 0.03, cz + 0.33);
    camera.lookAt(cx + 0.034, cy + 0.028, cz + 0.088);
} else if (view === "hair") {
    camera.position.set(cx - 0.26, cy + 0.16, cz - 0.4);
    camera.lookAt(cx - 0.005, cy + 0.03, cz - 0.03);
} else {
    camera.position.set(cx - 0.4, cy - 0.01, cz + 0.3);
    camera.lookAt(cx - 0.06, cy - 0.02, cz + 0.03);
}

renderer.setAnimationLoop(() => renderer.render(scene, camera));
