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
