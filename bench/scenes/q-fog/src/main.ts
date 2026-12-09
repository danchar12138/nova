// Quality suite Q-Fog (docs/roadmap-quality.md Q6): volumetric lighting stress views, procedural and deterministic, selected with `view=`.
//   hall    a dark hall, 8 shadow casting spot and point lights (plus 24 small lights that do not cast shadows) shining through thick fog between
//           pillars: the beams of the local lights are cut by the pillars.
//   shafts  a low sun at sunset behind a colonnade and rows of trees stretching 900 m away: light shafts over a large distance (the cascaded shadow
//           maps end at 120 m).
//   clouds  a cumulus layer with the sun just above the horizon: sunlit edges, dark bases, sky and ground light.
// Flags after the name (`hall-ref`): `ref` renders the ground truth (renderer.fog.reference / clouds.reference: brute force march or Monte Carlo
// volume path tracing, averaged over the frames of the run), `name=value` sets a numeric or boolean property of the fog or the clouds (tuning), `legacy` turns off the features Q6 added (fog: ray traced sun and local light shadows,
// light extinction; clouds: the Q6 lighting), `nofx` draws the scene without fog or clouds. The measurement script is tools/nova_tools/fog_suite.py.
import {
    AmbientLight, Atmosphere, BoxGeometry, CylinderGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer,
    Scene, SphereGeometry, SpotLight, VolumetricClouds, renderConfig,
} from "nova";
import { ACESFilmicToneMapping } from "nova";

const renderer = new Renderer();
renderer.toneMapping = ACESFilmicToneMapping;   // the references were made with the Hill fit; pinned so the suite measures the lighting, not the default tone mapper (ADR 0034)
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["shafts", "clouds"].includes(viewName) ? viewName : "hall";
const has = (f: string) => flags.includes(f);

const stone = new MeshStandardMaterial({ color: 0x9a948a, roughness: 0.85 });
const dark = new MeshStandardMaterial({ color: 0x585450, roughness: 0.9 });
const wood = new MeshStandardMaterial({ color: 0x4a3524, roughness: 0.9 });
const leaf = new MeshStandardMaterial({ color: 0x2c4a22, roughness: 0.95 });

function box(w: number, h: number, d: number, x: number, y: number, z: number, material = stone): Mesh {
    const m = new Mesh(new BoxGeometry(w, h, d), material);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
}

/** Tuning for the measurement scripts: a flag `scatterEnergy=0.6` (`clouds-scatterEnergy=0.6`) sets a numeric property of the clouds or of the fog. */
function tune(target: object): void {
    for (const f of flags) {
        const [k, v] = f.split("=");
        if (k && v !== undefined) (target as Record<string, unknown>)[k] = v === "true" ? true : v === "false" ? false : Number(v);
    }
}

/** Deterministic random numbers (the scene must be identical in every run). */
let seed = 20261207;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 6000);
const fog = renderer.fog;

if (view === "hall") {
    renderer.toneMappingExposure = 1.2;
    box(40, 0.4, 56, 0, -0.2, -22, dark);            // floor
    box(40, 0.4, 56, 0, 8.2, -22, dark);             // ceiling
    box(0.4, 8, 56, -10, 4, -22, stone);             // side walls
    box(0.4, 8, 56, 10, 4, -22, stone);
    box(20, 8, 0.4, 0, 4, -50, stone);               // far wall
    for (let i = 0; i < 8; i++) for (const x of [-4.5, 4.5]) box(1, 8, 1, x, 4, -4 - 5 * i);
    scene.add(new AmbientLight(0x6070a0, 0.03));
    // Eight lights with shadows: six spots under the ceiling at the walls aiming across the aisle (the pillars cut their beams), two hanging points.
    const spots: Array<[number, number]> = [[-7.5, -6.5], [7.5, -11.5], [-7.5, -16.5], [7.5, -21.5], [-7.5, -26.5], [7.5, -31.5]];
    spots.forEach(([x, z], i) => {
        const s = new SpotLight(i % 2 ? 0xffc890 : 0xa0c8ff, 320, 0, 0.5, 0.35);
        s.position.set(x, 7.6, z);
        s.target.position.set(-x * 0.2, 0, z - 1.5);
        s.radius = 0.15;
        s.castShadow = true;
        scene.add(s, s.target);
    });
    for (const z of [-14, -27]) {
        const l = new PointLight(0xfff0d8, 140, 0);
        l.position.set(0, 4.2, z);
        l.radius = 0.25;
        l.castShadow = true;
        scene.add(l);
    }
    // 24 small lights along the walls (no shadows): enough lights for the clustered light lists.
    for (let i = 0; i < 24; i++) {
        const l = new PointLight(i % 3 === 0 ? 0xff8040 : 0x60a0ff, 4, 7);
        l.position.set(i % 2 ? 9.2 : -9.2, 1 + (i % 4) * 0.3, -3 - 2 * Math.floor(i / 2));
        scene.add(l);
    }
    fog.density = 0.04;
    fog.heightFalloff = 0.004;
    fog.anisotropy = 0.45;
    fog.near = 0.3;
    fog.far = 80;
    camera.position.set(0.8, 1.7, 3);
    camera.lookAt(-0.4, 2.6, -30);
} else if (view === "shafts") {
    const atmosphere = new Atmosphere();
    atmosphere.setSunElevation(6, 22);
    renderer.atmosphere = atmosphere;
    renderer.toneMappingExposure = atmosphere.suggestedExposure(0.75, 48);
    const ground = new Mesh(new PlaneGeometry(8000, 8000), new MeshStandardMaterial({ color: 0x5c5a48, roughness: 0.95 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    // A colonnade 25 m ahead and a forest of 160 trees (trunk + crown) out to 900 m.
    for (let i = 0; i < 7; i++) box(1.6, 14, 1.6, -18 + i * 6, 7, -25, stone);
    box(40, 1.2, 4, 0, 14.6, -25, stone);
    for (let i = 0; i < 160; i++) {
        const dist = 45 + Math.pow(rnd(), 1.4) * 860;
        const x = (rnd() - 0.5) * (80 + dist * 0.9);
        const h = 9 + rnd() * 9, r = 3 + rnd() * 3;
        const trunk = new Mesh(new CylinderGeometry(0.35, 0.5, h, 8), wood);
        trunk.position.set(x, h / 2, -dist);
        const crown = new Mesh(new SphereGeometry(r, 12, 8), leaf);
        crown.position.set(x, h + r * 0.6, -dist);
        for (const m of [trunk, crown]) { m.castShadow = m.receiveShadow = true; scene.add(m); }
    }
    const sun = new DirectionalLight(0xffffff, 3);
    sun.castShadow = true;
    sun.shadow.distance = 120;
    sun.shadow.mapSize.set(4096, 4096);
    scene.add(sun);
    atmosphere.sun = sun;
    fog.density = 0.006;
    fog.heightFalloff = 0.012;
    fog.anisotropy = 0.8;
    fog.near = 0.3;
    fog.far = 1500;
    camera.position.set(0, 1.7, 4);
    camera.lookAt(2, 7, -60);
} else {
    const atmosphere = new Atmosphere();
    atmosphere.setSunElevation(5, 40);
    renderer.atmosphere = atmosphere;
    renderer.toneMappingExposure = atmosphere.suggestedExposure(0.75, 48);
    const ground = new Mesh(new PlaneGeometry(8000, 8000), new MeshStandardMaterial({ color: 0x4a5238, roughness: 0.95 }));
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
    const sun = new DirectionalLight(0xffffff, 3);
    scene.add(sun);
    atmosphere.sun = sun;
    camera.position.set(0, 2, 0);
    camera.lookAt(0, 72, -250);
    camera.far = 80000;
    camera.updateProjectionMatrix();
    if (!has("nofx")) {
        const clouds = new VolumetricClouds();
        clouds.base = 1500;
        clouds.top = 4200;
        clouds.coverage = 0.55;
        clouds.type = 0.85;
        clouds.windSpeed = 0;
        clouds.timeScale = 0;
        clouds.fadeDistance = 1e8;
        clouds.maxDistance = 40000;
        if (has("ref")) { clouds.reference = true; clouds.referencePaths = 4; }
        renderer.effects.add(clouds);
        tune(clouds);
    }
}

if (view !== "clouds" && !has("nofx")) {
    fog.enabled = true;
    tune(fog);
    if (has("ref")) fog.reference = true;
    if (has("legacy")) { fog.rayTracedSun = false; fog.localShadows = false; fog.lightExtinction = false; }
}

renderer.setAnimationLoop(() => renderer.render(scene, camera));
