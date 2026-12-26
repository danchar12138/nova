import { AmbientLight, Color, DirectionalLight, FogDensityGrid, FogVolume, LeafMaterial, Mesh, MeshBasicMaterial,
    MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

function fixture() {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    const camera = new PerspectiveCamera(0.05, 1, 0.001, 10);
    camera.position.z = 1;
    const scene = new Scene();
    scene.background = new Color(0);
    const back = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0xffffff }));
    back.position.z = -1;
    scene.add(back);
    const fog = renderer.fog;
    fog.enabled = true; fog.density = fog.anisotropy = 0;
    const volume = fog.add(new FogVolume({ size: [2, 2, 1], density: 1, edge: 0, color: [0, 0, 0] }));
    return { renderer, fog, volume, camera, scene, back };
}

function grid(...samples: number[]) {
    return new FogDensityGrid([1, 1, samples.length], new Float32Array(samples));
}

it("fog grid > rejects invalid normalized samples and shapes before GPU allocation", () => {
    for (const [shape, cells] of [[[0, 1, 1], []], [[1, 0.5, 2], [0]], [[2, 1, 1], [1]],
        [[1, 1, 1], [-0.01]], [[1, 1, 1], [1.01]], [[1, 1, 1], [NaN]], [[1, 1, 1], [Infinity]]] as const) {
        let rejected = false;
        try { new FogDensityGrid(shape, new Float32Array(cells)); }
        catch (e) { rejected = String(e).includes("NV-RENDER-0001"); }
        expect(rejected).toBe(true);
    }
});

it("fog grid > checks camera, shadow, mirror, free flight and snapshot changes against analytic slabs", async () => {
    const { renderer, fog, volume, camera, scene, back } = fixture();
    renderer.mode = "reference";
    const ref = renderer.reference;
    ref.fog = fog; ref.maxRadiance = ref.maxBounces = 0;
    ref.spp = ref.samplesPerFrame = 2048; ref.sampleOffset = 131072;
    const rows: object[] = [], failures: string[] = [];
    async function check(label: string, expected: number) {
        renderer.render(scene, camera);
        const { pixels, samples } = await ref.readRadiance();
        const mean = pixels.reduce((a, b) => a + b, 0) / pixels.length;
        const worst = Math.max(...pixels.map(x => Math.abs(x - expected)));
        rows.push({ label, samples, expected, mean, worst });
        if (!(samples === ref.spp && Math.abs(mean - expected) < 0.004 && worst < 0.065)) failures.push(label);
        writeFile(".nova/grid133-reference.json", JSON.stringify({ rows, failures }));
    }
    try {
        // Equal-width cell centers with clamped endpoints integrate to the arithmetic mean, also for an odd depth.
        const input = new Float32Array([0, 0.25, 0.75, 1, 0, 0.5, 0.75, 0.5, 0, 0.75, 0.75, 0]);
        volume.grid = new FogDensityGrid([2, 2, 3], input);
        input.fill(1);
        for (const [x, y, depth] of [[-0.75, -0.75, 0], [0.75, -0.75, 0.5], [-0.75, 0.75, 0.75], [0.75, 0.75, 0.5], [0, 0, 0.4375]] as const) {
            camera.position.set(x, y, 1);
            await check(`clamp and interpolate ${x},${y}`, Math.exp(-depth));
        }
        volume.grid = grid(0, 0.5, 1);
        await check("axial", Math.exp(-0.5));
        volume.grid = grid(0, 0, 0);
        await check("same resolution replacement", 1);
        volume.grid = grid(0, 0.5, 1);
        const second = fog.add(new FogVolume({ grid: volume.grid, size: [2, 2, 1], density: 0.5, edge: 0, color: [0, 0, 0] }));
        await check("shared in overlap", Math.exp(-0.75));
        second.grid = grid(0.25);
        await check("different payloads", Math.exp(-0.625));
        second.grid = null;
        await check("also homogeneous", Math.exp(-1));
        fog.remove(second);
        const receiver = new Mesh(new PlaneGeometry(4, 4), new LeafMaterial({ color: 0xffffff }));
        receiver.position.z = -1;
        const sun = new DirectionalLight(0xffffff, Math.PI);
        sun.position.z = 1; sun.angularSize = 0.0002;
        scene.remove(back); scene.add(receiver, sun);
        await check("camera and sun", Math.exp(-1));
        const mirror = new Mesh(new PlaneGeometry(4, 4), new MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0 }));
        mirror.position.z = -1;
        const sky = new AmbientLight(0xffffff, Math.PI);
        scene.remove(receiver, sun); scene.add(mirror, sky); ref.maxBounces = 1;
        await check("camera and mirror", Math.exp(-1));
        scene.remove(mirror, sky); ref.maxBounces = 0;
        volume.color = [1, 1, 1]; back.position.x = 6; sun.position.z = -1;
        scene.add(back, sun);
        // The two complementary segments of a single forward event see total depth 0.5, independent of its location.
        await check("isotropic scatter", 0.5 * Math.exp(-0.5) / 4);
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});

it("fog grid > both playable integrations discard the previous snapshot before compositing", async () => {
    const { renderer, camera, scene, volume, fog } = fixture();
    renderer.mode = "raster";
    fog.near = 0.1; fog.far = 2; fog.resolution = [16, 16, 128]; fog.referenceSteps = 512;
    const rows: object[] = [], failures: string[] = [];
    try {
        for (const march of [false, true]) {
            fog.reference = march;
            for (const [label, profile, depth] of [["gradient", grid(0, 1), 0.5], ["empty", grid(0, 0), 0],
                ["homogeneous", null, 1], ["restored", grid(0.25), 0.25]] as const) {
                volume.grid = profile;
                renderer.render(scene, camera);
                const image = await linearSceneRgb(renderer), expected = Math.exp(-depth);
                const worst = Math.max(...image.map(value => Math.abs(value - expected)));
                rows.push({ march, label, expected, first: image[0], worst });
                if (!(worst < (march ? 0.008 : 0.035))) failures.push(`${march}:${label}`);
                writeFile(".nova/grid133-playable.json", JSON.stringify({ rows, failures }));
            }
        }
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
