import { Color, DirectionalLight, FogDensityGrid, FogVolume, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry,
    PointLight, RectAreaLight, Renderer, Scene, SpotLight } from "nova";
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
    // Both hard boundaries can straddle steps. At most two uncertain cells times 1/4 radiance over [0.125, 2].
    fog.resolution = [12, 12, 256]; fog.referenceSteps = 1024; fog.near = 0.125; fog.far = 2;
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

it("exact graphics > incident fog > rectangular radiance follows projected area and sidedness", async () => {
    const renderer = new Renderer({ width: 12, height: 12, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(0.01, 1, 0.001, 100);
    scene.background = new Color(0); camera.position.z = 1;
    const back = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0 }));
    const lamp = new RectAreaLight(0xffffff, 4 * Math.PI);
    back.position.z = -1; scene.add(back, lamp);
    const fog = renderer.fog;
    fog.enabled = true; fog.density = fog.ambientScale = fog.anisotropy = 0;
    fog.lightExtinction = false; fog.temporalWeight = 1;
    fog.resolution = [12, 12, 256]; fog.referenceSteps = 512; fog.near = 0.125; fog.far = 2;
    fog.add(new FogVolume({ size: [2, 2, 1], density: 1, edge: 0 }));
    // Independent midpoint integration over the emitting surface and the 1 m camera segment.
    // 4 pi radiance cancels the isotropic phase. Depth t inside the medium gives exp(-t).
    function integral(x: number, z: number, width: number, height: number, g = 0, extinction = false, blocked = false) {
        const n = g === 0 && !extinction ? 64 : 112;
        let sum = 0;
        for (let k = 0; k < n; k++) {
            const t = (k + 0.5) / n, h = z - 0.5 + t, weight = Math.exp(-t) * h;
            for (let i = 0; i < n; i++) {
                const u = x + width * ((i + 0.5) / n - 0.5);
                for (let j = 0; j < n; j++) {
                    const v = height * ((j + 0.5) / n - 0.5), d2 = u * u + v * v + h * h;
                    // The blocker at z=0.6 covers x >= 0.15. The ray may exit through a side of the box.
                    if (blocked && u * (0.1 + t) >= 0.15 * h) continue;
                    const d = Math.sqrt(d2), length = d * Math.min(t / h, 1 / Math.max(Math.abs(u), Math.abs(v)));
                    const phase = (1 - g * g) / (1 + g * g + 2 * g * h / d) ** 1.5;
                    sum += weight * phase * (extinction ? Math.exp(-length) : 1) / (d2 * d);
                }
            }
        }
        return sum * width * height / n ** 3;
    }
    const rows: object[] = [], failures: string[] = [];
    try {
        for (const [x, z, width, height] of [[0, 0.62, 3, 2], [0.6, 1, 0.4, 1], [0, 4, 0.2, 0.15]] as const) {
            const front = integral(x, z, width, height);
            lamp.position.set(x, 0, z); lamp.width = width; lamp.height = height;
            for (const reference of [false, true]) for (const face of ["front", "back", "both"]) {
                lamp.rotation.y = face === "front" ? 0 : Math.PI; lamp.twoSided = face === "both";
                fog.reference = reference;
                renderer.render(scene, camera);
                const image = await linearSceneRgb(renderer), mean = image.reduce((a, b) => a + b, 0) / image.length;
                const expected = face === "back" ? 0 : front;
                rows.push({ x, z, width, height, reference, face, expected, mean });
                if (!(Math.abs(mean - expected) <= Math.max(0.00001, expected * 0.035))) failures.push(`${z}:${reference}:${face}`);
            }
        }
        lamp.rotation.y = 0; lamp.twoSided = false; lamp.castShadow = true;
        const blocker = new Mesh(new PlaneGeometry(4, 4), back.material);
        blocker.position.set(2.15, 0, 0.6); blocker.castShadow = blocker.rayOnly = true;
        const second = new RectAreaLight(0xffffff, Math.PI, 2, 1);
        second.position.set(0.85, 0, 0.65); second.castShadow = true;
        fog.reference = false;
        for (const [x, g, extinction, budget] of [
            [0, -0.85, false, 0], [0, 0.6, true, 0], [0.85, 0, true, 0], [0.85, -0.85, true, 0],
            [0.85, -0.6, true, 1], [0.85, -0.6, true, 2],
        ] as const) {
            if (budget === 1) scene.add(blocker, second);
            lamp.position.set(x, 0, 0.65); lamp.width = 2; lamp.height = 1;
            fog.anisotropy = g; fog.lightExtinction = extinction;
            fog.localShadows = budget > 0; fog.localShadowRays = Math.max(1, budget);
            const expected = integral(x, 0.65, 2, 1, g, extinction, budget > 0) * (budget ? 1.25 : 1);
            let mean = 0;
            for (let frame = 0; frame < 6; frame++) {
                renderer.render(scene, camera);
                const image = await linearSceneRgb(renderer);
                mean += image.reduce((a, b) => a + b, 0) / (image.length * 6);
            }
            rows.push({ x, g, extinction, budget, expected, mean });
            if (!(Math.abs(mean / expected - 1) < 0.035)) failures.push(`${x}:${g}:${extinction}:${budget}`);
        }
        writeFile(".nova/incident-rect.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
