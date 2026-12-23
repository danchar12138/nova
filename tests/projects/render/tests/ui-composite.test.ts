import { UiComposite, Renderer, Scene, PerspectiveCamera, Color, TextureUsage, createTexture } from "nova";
import { it, expect } from "nova/test";

it("UI > SDR linear-light blend is explicit and legacy encoded blending stays available", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    scene.background = new Color(0);
    const layer = createTexture({ width: 16, height: 16, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const data = new Uint8Array(16 * 16 * 4).fill(255);
    for (let i = 3; i < data.length; i += 4) data[i] = 128;
    const red = async () => {
        renderer.render(scene, camera);
        const shot = await renderer.outputTexture.read();
        return new Uint8Array(shot.data)[8 * shot.rowPitch + 32]!;
    };
    try {
        layer.write(data);
        renderer.ui = layer;
        const encoded = await red();
        expect(Math.abs(encoded - 128)).toBeLessThan(3);
        renderer.uiBlendSpace = "linear";
        const linear = await red();
        expect(Math.abs(linear - 188)).toBeLessThan(2);
        renderer.uiBlendSpace = "encoded";
        expect(await red()).toBe(encoded);
    } finally { renderer.dispose(); layer.dispose(); }
});

it("UI > standalone composition handles fractional alpha, endpoints, odd sizes and invalid inputs", async () => {
    const pass = new UiComposite();
    const width = 13, height = 9;
    const texture = (w: number) => createTexture({ width: w, height, format: "rgba8unorm",
        usage: TextureUsage.Sampled | TextureUsage.Storage | TextureUsage.CopyDst | TextureUsage.CopySrc });
    const scene = texture(width), layer = texture(width), output = texture(width), wrong = texture(12);
    const base = new Uint8Array(width * height * 4), ui = new Uint8Array(base.length);
    const decode = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    const encode = (v: number) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
    try {
        for (let i = 0; i < width * height; i++) {
            base.set([i * 17 % 256, 9, 252, 255], i * 4);
            ui.set([255, i * 13 % 256, 4, [0, 64, 128, 192, 255][i % 5]!], i * 4);
        }
        scene.write(base); layer.write(ui);
        expect(() => pass.dispatch(scene, wrong, output)).toThrow("NV-GPU-0007");
        expect(() => pass.dispatch(scene, layer, scene)).toThrow("NV-GPU-0007");
        expect(() => pass.dispatch(scene, layer, output, { mode: "pq" })).toThrow("NV-GPU-0007");
        expect(() => pass.dispatch(scene, layer, output, { mode: "bad" as "sdr" })).toThrow("NV-GPU-0007");
        for (const mode of ["sdr-linear", "sdr"] as const) {
            pass.dispatch(scene, layer, output, { mode });
            const shot = await output.read(), pixels = new Uint8Array(shot.data);
            let maxError = 0;
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4, a = ui[i + 3]! / 255, j = y * shot.rowPitch + x * 4;
                for (let c = 0; c < 3; c++) {
                    const b = base[i + c]! / 255, f = ui[i + c]! / 255;
                    const expected = mode === "sdr" ? b * (1 - a) + f * a : encode(decode(b) * (1 - a) + decode(f) * a);
                    maxError = Math.max(maxError, Math.abs(pixels[j + c]! - expected * 255));
                }
                expect(pixels[j + 3]!).toBe(255);
            }
            expect(maxError).toBeLessThan(0.51);
        }
        pass.dispose();
        expect(scene.disposed).toBe(false);
        expect(layer.disposed).toBe(false);
        expect(output.disposed).toBe(false);
    } finally { pass.dispose(); scene.dispose(); layer.dispose(); output.dispose(); wrong.dispose(); }
});
