import { Color, PerspectiveCamera, Renderer, Scene } from "nova";
import { expect, it } from "nova/test";

it("reference accumulation > keeps constant sky radiance at high sample counts across frame partitions", async () => {
    const renderer = new Renderer({ width: 4, height: 4, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0;
    const scene = new Scene();
    // All components are well inside their nearest half-float rounding cells, but not exact binary fractions.
    const rgb = [0.65, 0.78, 0.92] as const;
    scene.background = new Color(...rgb);
    const camera = new PerspectiveCamera(50, 1, 0.01, 10);
    const spp = 131072;
    try {
        for (const frames of [1, 8]) {
            renderer.reference.sampleOffset = frames * spp;
            renderer.reference.spp = spp;
            renderer.reference.samplesPerFrame = spp / frames;
            for (let i = 0; i < frames; i++) renderer.render(scene, camera);
            expect(renderer.reference.samples).toBe(spp);
            const image = await renderer.sceneColor.read();
            expect(image.format).toBe("RGBA16_FLOAT");
            const data = new DataView(image.data);
            for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) for (let c = 0; c < 3; c++) {
                // On [0.5, 1) binary16 has spacing 2^-11 and exponent field 14.
                const expected = 14 * 1024 + Math.round((rgb[c]! - 0.5) * 2048);
                expect(data.getUint16(y * image.rowPitch + x * 8 + c * 2, true)).toBe(expected);
            }
        }
    } finally {
        renderer.dispose();
    }
});


it("reference radiance > preserves bright unclamped scene-linear energy across exposure and frame partitions", async () => {
    const renderer = new Renderer({ width: 17, height: 19, present: false });
    renderer.mode = "reference";
    renderer.autoExposure = false;
    renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(50, 17 / 19, 0.01, 10);
    const rgb = [131072, 65536, 32768] as const;
    scene.background = new Color(...rgb);
    try {
        expect(renderer.reference.maxRadiance).toBe(0);
        for (const exposure of [0, 2]) for (const frames of [1, 4]) {
            renderer.toneMappingExposure = 2 ** exposure;
            renderer.reference.sampleOffset = (exposure + frames) * 32;
            renderer.reference.spp = 32;
            renderer.reference.samplesPerFrame = 32 / frames;
            for (let i = 0; i < frames; i++) renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance();
            expect(image.width).toBe(17);
            expect(image.height).toBe(19);
            expect(image.samples).toBe(32);
            expect(image.sampleOffset).toBe((exposure + frames) * 32);
            expect(image.maxRadiance).toBe(0);
            expect(image.pixels.length).toBe(17 * 19 * 3);
            for (let i = 0; i < image.pixels.length; i++) expect(image.pixels[i]).toBe(rgb[i % 3]);
        }
    } finally { renderer.dispose(); }
});

it("reference radiance > records an explicit biased clamp and rejects a readback changed by further rendering", async () => {
    const renderer = new Renderer({ width: 2, height: 2, present: false });
    renderer.mode = "reference";
    renderer.autoExposure = false;
    renderer.toneMappingExposure = 1;
    renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 10);
    scene.background = new Color(64, 64, 64);
    try {
        renderer.reference.spp = renderer.reference.samplesPerFrame = 8;
        renderer.reference.maxRadiance = 8;
        renderer.render(scene, camera);
        const image = await renderer.reference.readRadiance();
        expect(image.maxRadiance).toBe(8);
        for (const value of image.pixels) expect(value).toBe(8);
        const pending = renderer.reference.readRadiance();
        renderer.reference.sampleOffset = 32;
        renderer.render(scene, camera);
        let rejected = false;
        try { await pending; } catch { rejected = true; }
        expect(rejected).toBe(true);
    } finally { renderer.dispose(); }
});

it("reference settings > reject invalid or wrapping sample settings before dispatch", async () => {
    const renderer = new Renderer({ width: 2, height: 2, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 10);
    try {
        let rejected = false;
        try { await renderer.reference.readRadiance(); } catch { rejected = true; }
        expect(rejected).toBe(true);
        for (const [name, value] of [["spp", -1], ["spp", 1.5], ["sampleOffset", NaN],
            ["sampleOffset", 4294967296], ["samplesPerFrame", Infinity], ["maxBounces", -1],
            ["maxBounces", 4294967295], ["maxRadiance", -1], ["maxRadiance", 1e40]] as const) {
            const old = renderer.reference[name];
            renderer.reference[name] = value;
            expect(() => renderer.render(scene, camera)).toThrow();
            renderer.reference[name] = old;
        }
        renderer.reference.sampleOffset = 4294967294;
        renderer.reference.spp = 4;
        expect(() => renderer.render(scene, camera)).toThrow();
    } finally { renderer.dispose(); }
});


it("reference radiance > rejects sanitized nonfinite paths and clears their diagnostic on scene reset", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.spp = 4;
    renderer.reference.samplesPerFrame = 2;
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 10);
    scene.background = new Color(Infinity, Infinity, Infinity);
    try {
        renderer.render(scene, camera);
        renderer.render(scene, camera);
        let rejected = false;
        try { await renderer.reference.readRadiance(); } catch { rejected = true; }
        expect(rejected).toBe(true);
        scene.background = new Color(0.5, 0.5, 0.5);
        renderer.render(scene, camera);
        const image = await renderer.reference.readRadiance();
        expect(image.samples).toBe(2);
        for (const value of image.pixels) expect(value).toBe(0.5);
    } finally { renderer.dispose(); }
});


it("reference settings > use the last uint32 sample index and reject the following wrapped sample", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.sampleOffset = 0xffffffff;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 1;
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 10);
    scene.background = new Color(0.5, 0.5, 0.5);
    try {
        renderer.render(scene, camera);
        const image = await renderer.reference.readRadiance();
        expect(image.sampleOffset).toBe(0xffffffff);
        expect(image.samples).toBe(1);
        for (const value of image.pixels) expect(value).toBe(0.5);
        renderer.reference.spp = 0;
        expect(() => renderer.render(scene, camera)).toThrow();
        expect(renderer.reference.samples).toBe(1);
    } finally { renderer.dispose(); }
});
