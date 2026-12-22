import { Color, DirectionalLight, FogDensityGrid, FogVolume, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry,
    PointLight, Renderer, Scene, SpotLight } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("incident fog > a layer outside the view attenuates incident light only between the source and scattering point", async () => {
    const renderer = new Renderer({ width: 12, height: 12, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(0.01, 1, 0.001, 100);
    scene.background = new Color(0); camera.position.z = 1;
    const back = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0 }));
    back.position.z = -1; scene.add(back);
    const fog = renderer.fog; fog.enabled = true; fog.density = fog.ambientScale = fog.anisotropy = 0;
    fog.resolution = [12, 12, 256]; fog.referenceSteps = 512; fog.near = 0.125; fog.far = 2;
    const column = fog.add(new FogVolume({ size: [0.2, 2, 1], density: 1, edge: 0 }));
    const slab = fog.add(new FogVolume({ position: [1, 0, 0], size: [0.5, 4, 4], density: 2, edge: 0, color: [0, 0, 0] }));
    const second = fog.add(new FogVolume({ position: [1, 0, 0], size: [0.5, 4, 4], density: 0.5, edge: 0, color: [0, 0, 0] }));
    const rows: object[] = [], failures: string[] = [];
    // Isotropic phase 1/(4 pi), sun illuminance pi / column.density, camera path one meter.
    const sun = new DirectionalLight(0xffffff, Math.PI); sun.angularSize = 0.0002;
    const point = new PointLight(0xffffff, 900 * Math.PI), spot = new SpotLight(0xffffff, 900 * Math.PI);
    async function check(light: string, label: string, depth: number) {
        renderer.render(scene, camera);
        if (fog.reference && fog.referenceFrames !== 1) failures.push(`stale:${label}`);
        const image = await linearSceneRgb(renderer);
        const expected = !fog.coverSky ? 0 : -Math.expm1(-column.density) / (4 * column.density) * Math.exp(-depth), worst = Math.max(...image.map(v => Math.abs(v - expected)));
        rows.push({ light, label, march: fog.reference, expected, mean: image.reduce((a, b) => a + b, 0) / image.length, first: image[0], worst });
        // Finite lights are 30 m away; even at the ends of the 1 m column inverse-square and angle errors are below 0.04%.
        if (!(worst < (fog.reference ? 0.001 : 0.004))) failures.push(`${light}:${label}:${fog.reference}`);
    }
    try {
        for (const march of [false, true]) {
            fog.reference = march;
            for (const [name, lamp] of [["sun", sun], ["point", point], ["spot", spot]] as const) {
                lamp.position.set(30, 0, 0); scene.add(lamp);
                second.enabled = false; slab.enabled = false; fog.lightExtinction = true;
                await check(name, "self", 0.1);
                slab.enabled = true; slab.shape = "box"; slab.rotationY = 0; slab.size = [0.5, 4, 4]; slab.position[0] = 1; slab.grid = null; slab.edge = 0;
                await check(name, "box", 1.1);
                slab.edge = 0.5; await check(name, "soft", 0.85);
                slab.edge = 0; slab.shape = "ellipsoid"; slab.size = [0.5, 4, 100]; await check(name, "ellipsoid", 1.1);
                slab.shape = "box"; slab.rotationY = Math.PI / 2; slab.size = [4, 4, 0.5];
                slab.grid = new FogDensityGrid([1, 1, 2], new Float32Array([1, 0]));
                await check(name, "rotated gradient", 0.6);
                second.enabled = true; await check(name, "overlap", 0.85);
                second.enabled = false; slab.position[0] = 32;
                await check(name, "beyond emitter", lamp === sun ? 0.6 : 0.1);
                fog.lightExtinction = false; await check(name, "explicit off", 0);
                scene.remove(lamp);
            }
        }
        scene.add(sun); second.enabled = false; slab.enabled = true;
        slab.grid = null; slab.position[0] = 1; slab.rotationY = 0; slab.size = [0.5, 4, 4]; slab.edge = 0.5;
        fog.lightExtinction = true;
        for (const march of [false, true]) {
            fog.reference = march;
            // One midpoint deliberately misses both ramps. Changing *only* the budget must discard that estimate.
            fog.lightSteps = 1; await check("sun", "one midpoint", 1.1);
            fog.lightSteps = 16; await check("sun", "sixteen midpoints", 0.85);
        }
        slab.enabled = false;
        for (const march of [false, true]) {
            fog.reference = march;
            for (const density of [1e-5, 5e-8]) {
                column.density = density; sun.intensity = Math.PI / density;
                await check("sun", `thin ${density}`, 0.1 * density);
            }
        }
        back.position.x = 10; column.density = 1; sun.intensity = Math.PI;
        for (const march of [false, true]) {
            fog.reference = march;
            fog.coverSky = true; await check("sun", "sky included", 0.1);
            fog.coverSky = false; await check("sun", "sky excluded", 0.1);
        }
        for (const n of [0, 1.5, 8388609, NaN]) {
            let rejected = false;
            try { fog.lightSteps = n; } catch (error) { rejected = String(error).includes("NV-RENDER-0001"); }
            if (!rejected || fog.lightSteps !== 16) failures.push(`invalid steps: ${n}`);
        }
        writeFile(".nova/incident137.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
