import { floatToHalf } from "nova/render/post/grading";
import { UI, pqDecode, pqEncode, rec709ToRec2020, UiComposite, Renderer, Scene, PerspectiveCamera, Color, TextureUsage, createTexture } from "nova";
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

it("UI > overlapping document fragments agree with ordered project layers over colored SDR, scRGB and PQ", async () => {
    const width = 16, height = 16, paper = 203, alpha = 128 / 255;
    const renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    const ui = new UI(renderer, { autoFrame: false, forwardInput: false }), pass = new UiComposite();
    const texture = (format: string) => createTexture({ width, height, format,
        usage: TextureUsage.Sampled | TextureUsage.CopyDst | TextureUsage.CopySrc | TextureUsage.Storage });
    const red = texture("rgba8unorm"), blue = texture("rgba8unorm");
    const mask = (dx: number, ch: number) => {
        const data = new Uint8Array(4 * width * height);
        for (let y = dx; y < dx + 12; y++) for (let x = dx; x < dx + 12; x++) {
            const i = 4 * (y * width + x);
            data[i + ch] = 255; data[i + 3] = 128;
        }
        return data;
    };
    try {
        const layer = ui.texture, r = mask(0, 0), b = mask(4, 2);
        red.write(r); blue.write(b);
        ui.load(`<rml><head><style>
            div{position:absolute;display:block;width:12dp;height:12dp;top:0dp;left:0dp;background-color:#ff000080;}
            #b{left:4dp;top:4dp;background-color:#0000ff80;}
        </style></head><body><div></div><div id="b"></div></body></rml>`);
        ui.update(0);
        for (const mode of ["sdr", "sdr-linear", "pq", "scrgb"] as const) {
            const hdr = mode === "pq" || mode === "scrgb", options = { mode, paperWhiteNits: paper };
            renderer.uiBlendSpace = mode === "sdr-linear" ? "linear" : "encoded";
            ui.blendSpace = hdr ? "linear" : renderer.hdrOutput ? renderer.uiBlendSpace : null;
            ui.draw();
            expect(ui.lastFrame.blendSpace).toBe(mode === "sdr" ? "encoded" : "linear");
            expect(ui.texture).toBe(layer);
            const target = () => texture(hdr ? "rgba16float" : "rgba8unorm");
            const scene = target(), first = target(), stacked = target(), flat = target();
            try {
                // Exactly representable scene values: also verify untouched PQ black remains zero.
                const base = mode === "pq" ? [0, 0.625, 0.375] : hdr ? [0.25, 6, 1.5] : [24, 169, 223];
                const pixels = new Float32Array(width * height * 4);
                for (let i = 0; i < pixels.length; i += 4) pixels.set([...base, hdr ? 1 : 255], i);
                if (hdr) {
                    const words = new Uint16Array(pixels.length);
                    floatToHalf(pixels, words); scene.write(words);
                } else scene.write(new Uint8Array(pixels));
                pass.dispatch(scene, red, first, options);
                pass.dispatch(first, blue, stacked, options);
                pass.dispatch(scene, layer, flat, options);
                const fg = mode === "pq" ? [rec709ToRec2020([paper, 0, 0]), rec709ToRec2020([0, 0, paper])]
                    : [[paper / 80, 0, 0], [0, 0, paper / 80]];
                const a = await flat.read(), d = await stacked.read();
                const data = new Uint8Array(a.data), ordered = new Uint8Array(d.data);
                const half = (word: number) => word < 1024 ? word * 2 ** -24 : (1024 + word % 1024) * 2 ** ((word >>> 10) - 25);
                expect(a.rowPitch).toBe(d.rowPitch);
                let error = 0;
                for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) {
                    const i = 4 * (y * width + x), j = y * a.rowPitch + (x * 4 + c) * (hdr ? 2 : 1);
                    if (!hdr) { error = Math.max(error, Math.abs(data[j]! - ordered[j]!)); continue; }
                    let expected = mode === "pq" ? pqDecode(base[c]!) : base[c]!;
                    if (r[i]) expected += (fg[0]![c]! - expected) * alpha;
                    if (b[i + 2]) expected += (fg[1]![c]! - expected) * alpha;
                    if (mode === "pq") expected = expected === 0 ? 0 : pqEncode(expected);
                    for (const image of [data, ordered]) {
                        const word = image[j]! | image[j + 1]! << 8;
                        if (expected === 0) expect(word).toBe(0);
                        error = Math.max(error, Math.abs(half(word) - expected));
                    }
                }
                expect(error).toBeLessThan(mode === "pq" ? 0.001 : hdr ? 0.018 : 2.1);
            } finally { scene.dispose(); first.dispose(); stacked.dispose(); flat.dispose(); }
        }
        ui.blendSpace = null;
        ui.draw();
        expect(ui.lastFrame.blendSpace).toBe(renderer.hdrOutput ? "linear" : "encoded");
        ui.blendSpace = "invalid" as "linear";
        expect(() => ui.draw()).toThrow("NV-UI-0001");
        ui.blendSpace = "encoded";
        ui.resize(24, 24); ui.update(0); ui.draw();
        expect(ui.lastFrame.blendSpace).toBe("encoded");
    } finally { pass.dispose(); ui.dispose(); renderer.dispose(); red.dispose(); blue.dispose(); }
});
