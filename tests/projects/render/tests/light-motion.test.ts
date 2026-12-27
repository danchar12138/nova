import { Color, DoubleSide, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene } from "nova";
import { expect, it } from "nova/test";

const width = 128, height = 80;

function receiver(shadows: boolean) {
    const scene = new Scene(), camera = new PerspectiveCamera(90, width / height, .1, 50);
    scene.background = new Color(0, 0, 0);
    camera.position.z = 4;
    scene.add(new Mesh(new PlaneGeometry(16, 10), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 })));
    const r = new Renderer({ width, height, present: false, upscaler: "off" });
    r.mode = "raster"; r.antialiasing = "none"; r.autoExposure = false;
    r.rayTracedShadows = shadows; r.rayTracedReflections = false;
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    async function read(count: number) {
        r.render(scene, camera);
        expect(r.info.lights).toBe(count);
        const { pixels } = await r.sceneColor.readFloats("rgb");
        expect(pixels.length).toBe(width * height * 3);
        return pixels;
    }
    return { r, scene, read };
}

it("standalone stages > light motion > clustered RGB follows a moving light across tiles and packed light indices", async () => {
    const { r, scene, read } = receiver(false);
    // Only the moving light emits red. Keep its entire footprint on the plane at every pose.
    const moving = new PointLight(0xff0000, 12, 1.5);
    const grid = Array.from({ length: 64 }, (_, i) => {
        const light = new PointLight(i % 2 ? 0x00ff00 : 0x0000ff, 2 + i % 5, 1.6);
        light.position.set((i % 8 - 3.5) * 1.5, Math.floor(i / 8) - 3.5, .8);
        return light;
    });
    try {
        const frames: Float32Array[] = [];
        r.lightCulling = "clustered";
        const positions = Array.from({ length: 17 }, (_, f) => (f - 8) * .5);
        for (let f = 0; f < positions.length; f++) {
            moving.position.set(positions[f], 0, .8);
            // Reparent the same lights to alternate the red index between 0 and 64.
            if (f % 2) scene.add(...grid, moving);
            else scene.add(moving, ...grid);
            frames.push(await read(grid.length + 1));
        }
        r.lightCulling = "off";
        scene.add(moving, ...grid);
        let maxError = 0, maxDriftPx = 0, minRed = Infinity, maxRed = 0, motion = 0;
        for (let f = 0; f < frames.length; f++) {
            moving.position.x = positions[f];
            const ref = await read(grid.length + 1), rgb = frames[f];
            let red = 0, moment = 0;
            for (let i = 0; i < rgb.length; i++) {
                maxError = Math.max(maxError, Math.abs(rgb[i] - ref[i]));
                if (i % 3 !== 0) continue;
                red += rgb[i]; moment += rgb[i] * (i / 3 % width + .5);
                if (f) motion += Math.abs(rgb[i] - frames[f - 1][i]);
            }
            // A 90 degree vertical field of view at 4 m gives 10 pixels per metre on the receiver.
            maxDriftPx = Math.max(maxDriftPx, Math.abs(moment / red - (width / 2 + positions[f] * height / 8)));
            minRed = Math.min(minRed, red); maxRed = Math.max(maxRed, red);
        }
        const energySpread = maxRed / minRed - 1, relativeMotion = motion / ((frames.length - 1) * maxRed);
        console.log(JSON.stringify({ lightMotion: "clustered", frames: frames.length, maxError, maxDriftPx, minRed, energySpread, relativeMotion }));
        expect(minRed).toBeGreaterThan(1);
        expect(relativeMotion).toBeGreaterThan(.2);
        expect(maxDriftPx).toBeLessThan(.1);
        expect(energySpread).toBeLessThan(.01);
        expect(maxError).toBeLessThan(.005);
    } finally { r.dispose(); }
});

async function compareMovingShadow(rows: number) {
    const { r, scene, read } = receiver(true);
    const blocker = new Mesh(new PlaneGeometry(1.6, 8), new MeshPhysicalMaterial({ side: DoubleSide }));
    blocker.rayOnly = blocker.castShadow = true;
    const lights = Array.from({ length: 6 * rows }, (_, i) => {
        const light = new PointLight(i % 2 ? 0xff9988 : 0x88bbff, 4 + i % 3, 6);
        light.position.set((i % 6 - 2.5) * .8, (Math.floor(i / 6) + .5) * 4 / rows - 2, 2);
        light.castShadow = true;
        return light;
    });
    scene.add(blocker, ...lights);
    try {
        const positions = [-6, -3, -2, -1, -.5, 0, .5, 1, 2, 3, 6];
        const frames: Float32Array[] = [];
        r.lightCulling = "clustered";
        for (const x of positions) {
            blocker.position.set(x, 0, 1);
            frames.push(await read(lights.length));
        }
        // The raster shadow budget traces every light up to four. With no ambient or indirect
        // term, summing linear HDR batches gives the full direct light for the same blocker pose.
        r.lightCulling = "off";
        let maxEnergyError = 0, maxPixelL1 = 0, maxBlockL1 = 0, maxDeltaL1 = 0, open = 0, blocked = 0;
        let previous: Float64Array | undefined;
        for (let f = 0; f < positions.length; f++) {
            blocker.position.x = positions[f];
            const rgb = frames[f], ref = new Float32Array(rgb.length);
            for (let start = 0; start < lights.length; start += 4) {
                lights.forEach((l, i) => { l.visible = i >= start && i < start + 4; });
                const batch = await read(4);
                for (let i = 0; i < ref.length; i++) ref[i] += batch[i];
            }
            // Four stochastic shadow rays are noisy per pixel. Keep raw L1 and also compare
            // signed RGB residuals summed over 8x8 regions, before and after differencing frames.
            const residual = new Float64Array(width * height * 3 / 64);
            let energy = 0, expected = 0, error = 0;
            for (let i = 0; i < ref.length; i++) {
                const pixel = Math.floor(i / 3), x = pixel % width, y = Math.floor(pixel / width);
                const block = Math.floor(y / 8) * (width / 8) + Math.floor(x / 8);
                residual[3 * block + i % 3] += rgb[i] - ref[i];
                energy += rgb[i]; expected += ref[i]; error += Math.abs(rgb[i] - ref[i]);
            }
            let blockError = 0, deltaError = 0;
            for (let i = 0; i < residual.length; i++) {
                blockError += Math.abs(residual[i]);
                if (previous) deltaError += Math.abs(residual[i] - previous[i]);
            }
            if (!f) open = expected;
            if (positions[f] === 0) blocked = expected;
            maxEnergyError = Math.max(maxEnergyError, Math.abs(energy / expected - 1));
            maxPixelL1 = Math.max(maxPixelL1, error / expected);
            maxBlockL1 = Math.max(maxBlockL1, blockError / expected);
            maxDeltaL1 = Math.max(maxDeltaL1, deltaError / expected);
            previous = residual;
        }
        console.log(JSON.stringify({ lightMotion: "shadows", lights: lights.length, frames: frames.length, open, blocked, maxEnergyError, maxPixelL1, maxBlockL1, maxDeltaL1 }));
        expect(open).toBeGreaterThan(1);
        expect(blocked / open).toBeLessThan(.8);
        expect(maxEnergyError).toBeLessThan(.03);
        expect(maxPixelL1).toBeLessThan(.4);
        expect(maxBlockL1).toBeLessThan(.08);
        expect(maxDeltaL1).toBeLessThan(.1);
    } finally { r.dispose(); }
}

it("standalone stages > light motion > sampled local shadows track an occluder against exact four-light batches", () => compareMovingShadow(4));

it("standalone stages > light motion > 48 overlapping shadow lights retain energy as a blocker crosses the receiver", () => compareMovingShadow(8));

function channelError(rgb: Float32Array, ref: Float32Array, channel: number) {
    let error = 0, expected = 0;
    for (let i = channel; i < ref.length; i += 3) {
        error += Math.abs(rgb[i] - ref[i]); expected += ref[i];
    }
    expect(expected).toBeGreaterThan(1);
    return error / expected;
}

it("standalone stages > light motion > equal-weight red and green shadow lights survive reordering across the cache limit", async () => {
    const { r, scene, read } = receiver(true);
    try {
        for (const count of [32, 64]) {
            // Swap the luminance coefficients to give the two colours equal sampling weights.
            const red = Array.from({ length: count / 2 }, () => new PointLight(0xff0000, .7152, 4));
            const green = Array.from({ length: count / 2 }, () => new PointLight(0x00ff00, .2126, 4));
            const lights = [...red, ...green];
            for (const light of lights) light.position.set(0, 0, 1);
            scene.add(...lights);
            // No blocker. Every light must contribute just as it does without visibility tests.
            r.lightCulling = "off";
            const ref = await read(count);
            for (const light of lights) light.castShadow = true;
            for (const culling of ["clustered", "off"] as const) {
                r.lightCulling = culling;
                let worst = 0;
                for (let f = 0; f < 6; f++) {
                    if (f % 2) scene.add(...green, ...red);
                    else scene.add(...red, ...green);
                    const rgb = await read(count);
                    worst = Math.max(worst, channelError(rgb, ref, 0), channelError(rgb, ref, 1));
                }
                console.log(JSON.stringify({ lightMotion: "reorder", count, culling, worstChannelL1: worst }));
                expect(worst).toBeLessThan(.03);
            }
            scene.remove(...lights);
        }
    } finally { r.dispose(); }
});

it("standalone stages > light motion > heavy lights after overflow are traced once and excluded from the sampled pool", async () => {
    const { r, scene, read } = receiver(true);
    // Each of the two late lights carries over a quarter of the weight. The blue pool is
    // made of identical emitters, so even a single draw from it gives the exact blue sum.
    const blue = Array.from({ length: 32 }, () => new PointLight(0x0000ff, .1, 4));
    const red = new PointLight(0xff0000, 3, 4), green = new PointLight(0x00ff00, 1, 4);
    const lights = [...blue, red, green];
    for (const light of lights) light.position.set(0, 0, 1);
    scene.add(...lights);
    try {
        r.lightCulling = "off";
        const ref = await read(lights.length);
        for (const light of lights) light.castShadow = true;
        r.lightCulling = "clustered";
        let worst = 0;
        for (let f = 0; f < 6; f++) {
            if (f % 2) scene.add(red, ...blue, green);
            else scene.add(...blue, red, green);
            const rgb = await read(lights.length);
            for (const channel of [0, 1, 2]) worst = Math.max(worst, channelError(rgb, ref, channel));
        }
        console.log(JSON.stringify({ lightMotion: "heavy", worstChannelL1: worst }));
        expect(worst).toBeLessThan(.01);
    } finally { r.dispose(); }
});
