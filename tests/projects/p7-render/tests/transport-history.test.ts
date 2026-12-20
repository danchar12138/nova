import { AmbientLight, BoxGeometry, Color, DirectionalLight, DoubleSide, FogDensityGrid, FogVolume, Mesh, MeshBasicMaterial,
    MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

function setup() {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = renderer.radianceCache.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(8, 1, 0.001, 100);
    scene.background = new Color(0);
    return { renderer, camera, scene };
}

it("transport history > the active map, first photon burst and converged path samples follow the current request", async () => {
    const { renderer, camera, scene } = setup();
    const c = renderer.caustics, ref = renderer.reference;
    renderer.mode = "reference"; ref.spp = 2; ref.samplesPerFrame = 1; ref.maxBounces = ref.maxRadiance = 0;
    c.referenceCapacity = 16384; c.referencePhotons = 8192; c.referenceBurst = 3; c.referenceCellSize = 0.1;
    const glass = new Mesh(new BoxGeometry(0.4, 2, 2), new MeshPhysicalMaterial({ side: DoubleSide, transmission: 1, roughness: 0, ior: 1.333 }));
    const sun = new DirectionalLight(0xffffff, Math.PI); sun.position.set(-1, 0, 0); sun.angularSize = 0.0002;
    const receiver = new Mesh(new PlaneGeometry(2, 2), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 }));
    camera.position.set(1.5, 0, 5); receiver.position.x = 1.5; receiver.rotation.y = -Math.PI / 4;
    scene.add(glass, receiver, sun);
    const rows: object[] = [], failures: string[] = [];
    async function check(label: string, channel = -1, active = true, restart = true) {
        for (const frame of [1, 2]) {
            renderer.render(scene, camera);
            const { samples, pixels } = await ref.readRadiance(), stats = c.stats;
            const rgb = [0, 1, 2].map(k => pixels.reduce((sum, v, j) => j % 3 === k ? sum + v : sum, 0) / (pixels.length / 3));
            const photons = active ? c.referencePhotons * (restart && frame === 1 ? c.referenceBurst : 1) : 0;
            rows.push({ label, frame, samples, rgb, ...stats });
            if (stats.active !== active || stats.photons !== photons || stats.emitters !== Number(active) || samples !== (restart ? frame : 2) ||
                !rgb.every((v, k) => active && (channel === -1 || channel === k) ? v > 0.2 : v < 0.001)) failures.push(`${label}:${frame}`);
        }
    }
    try {
        await check("white");
        sun.color.setRGB(0, 0, 0); await check("off", -1, false);
        sun.color.setRGB(1, 0, 0); await check("red", 0);
        sun.color.setRGB(0, 1, 0); await check("green", 1);
        c.enabled = false; await check("disabled", -1, false);
        c.enabled = true; await check("enabled", 1);
        c.referencePhotons = 16384; await check("photons", 1);
        c.referenceCellSize = 0.08; await check("size", 1);
        c.referenceBurst = 5; await check("burst", 1);
        c.referenceCapacity *= 2; await check("capacity", 1);
        c.maxSteps = 6; await check("steps", 1);
        c.photons *= 2; await check("inactive settings", 1, true, false);
        glass.traced = false; renderer.mode = "pt"; renderer.render(scene, camera); await linearSceneRgb(renderer);
        if (c.stats.active || c.stats.casters !== 0) failures.push("playable exclusions");
        renderer.mode = "reference"; await check("full geometry", 1);
        c.referencePhotons = 65537; await check("partial row", 1);
        const rejected: string[] = [];
        for (const [key, invalid] of [["referencePhotons", 0], ["referencePhotons", 4294901761], ["referenceCapacity", 2 ** 32],
            ["referenceCellSize", 1e-100], ["referenceBurst", 1.5], ["maxSteps", 33]] as const) {
            const saved = c[key]; c[key] = invalid;
            try { renderer.render(scene, camera); }
            catch (e) { if (String(e).includes("NV-RENDER-0001") && String(e).includes(key)) rejected.push(key); }
            finally { c[key] = saved; }
        }
        if (rejected.length !== 6) failures.push("invalid budget");
        writeFile(".nova/photons134.json", JSON.stringify({ rows, rejected, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});

it("transport history > the playable pixel march follows symmetric camera motion without a manual reset", async () => {
    const { renderer, camera, scene } = setup();
    renderer.mode = "raster"; renderer.caustics.enabled = false;
    const back = new Mesh(new PlaneGeometry(5, 5), new MeshBasicMaterial({ color: 0xffffff }));
    back.position.z = -1; scene.add(back);
    const fog = renderer.fog; fog.enabled = fog.reference = true; fog.referenceSteps = 512; fog.density = 0; fog.far = 2;
    const layer = fog.add(new FogVolume({ size: [2, 2, 1], density: 1, edge: 0, color: [0, 0, 0], grid: new FogDensityGrid([2, 1, 1], new Float32Array([0, 1])) }));
    const rows: object[] = [], failures: string[] = [];
    try {
        for (const x of [-0.75, 0.75, -0.75]) {
            camera.position.set(x, 0, 1);
            for (const frame of [1, 2]) {
                renderer.render(scene, camera);
                const image = await linearSceneRgb(renderer), expected = x < 0 ? 1 : Math.exp(-1);
                const worst = Math.max(...image.map(v => Math.abs(v - expected)));
                rows.push({ x, frame, worst, first: image[0] });
                if (!(worst < 0.008 && fog.referenceFrames === frame)) failures.push(`${x}:${frame}`);
            }
        }
        layer.grid = null; layer.color = [1, 1, 1]; fog.ambientScale = 1;
        back.material = new MeshBasicMaterial({ color: 0 });
        const ambient = new AmbientLight(0xffffff, Math.PI); scene.add(ambient);
        for (const power of [1, 0, 1]) {
            ambient.intensity = power * Math.PI;
            renderer.render(scene, camera);
            const image = await linearSceneRgb(renderer), expected = power * (1 - Math.exp(-1));
            const worst = Math.max(...image.map(v => Math.abs(v - expected)));
            rows.push({ power, worst, first: image[0] });
            if (!(worst < 0.008 && fog.referenceFrames === 1)) failures.push(`ambient:${power}`);
        }
        writeFile(".nova/march134.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});

it("transport history > photons cross independent grid layers before and after a dielectric, including dim paths", async () => {
    const { renderer, camera, scene } = setup();
    renderer.mode = "reference";
    const c = renderer.caustics, ref = renderer.reference;
    ref.spp = ref.samplesPerFrame = 1; ref.maxBounces = ref.maxRadiance = 0;
    c.referenceCapacity = 1 << 17; c.referenceCellSize = 0.04;
    const glass = new Mesh(new BoxGeometry(0.4, 4, 4), new MeshPhysicalMaterial({ side: DoubleSide, transmission: 1, roughness: 0, ior: 1.333 }));
    glass.position.x = -0.2;
    const sun = new DirectionalLight(0xffffff, Math.PI); sun.position.set(-1, 0, 0); sun.angularSize = 0.0002;
    const receiver = new Mesh(new PlaneGeometry(2, 2), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 }));
    camera.position.set(1.5, 0, 5); receiver.position.x = 1.5; receiver.rotation.y = -Math.PI / 4;
    scene.add(glass, receiver, sun);
    const fog = renderer.fog; fog.enabled = true; fog.density = 0; ref.fog = fog;
    const before = fog.add(new FogVolume({ position: [-6, 0, 0], size: [0.5, 4, 4], density: 0.8, edge: 0, color: [0, 0, 0] }));
    const after = fog.add(new FogVolume({ position: [0.5, 0, 0], size: [0.4, 4, 4], density: 1, edge: 0, color: [0, 0, 0] }));
    const grid = (a: number, b: number) => new FogDensityGrid([2, 1, 1], new Float32Array([a, b]));
    const rows: object[] = [], failures: string[] = [];
    let base = 0;
    async function check(label: string, expected: number) {
        renderer.render(scene, camera);
        const { pixels } = await ref.readRadiance();
        const mean = pixels.reduce((a, b) => a + b, 0) / pixels.length;
        if (!base) base = mean;
        const ratio = mean / base, error = Math.abs(ratio - expected);
        rows.push({ label, mean, ratio, expected, error, ...c.stats });
        if (!(base > 0.2 && error < 0.006 && c.stats.photons === 67108864)) failures.push(label);
    }
    try {
        before.grid = after.grid = grid(0, 0);
        await check("empty", 1);
        before.grid = grid(1, 0); after.grid = grid(0, 1);
        await check("two gradients", Math.exp(-0.4));
        after.grid = grid(0, 0);
        await check("upstream only", Math.exp(-0.2));
        // Optical depth ln(200) and 200 times the irradiance must cancel. Keep this absorber homogeneous.
        before.grid = null; before.density = 2 * Math.log(200); sun.intensity *= 200;
        await check("half percent throughput", 1);
        writeFile(".nova/layers134.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
