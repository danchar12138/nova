import { BufferUsage, DataTexture, buildMipChainRgba8, createBuffer, createComputePipeline } from "nova";
import { GpuSceneResources } from "nova/render/gpuscene";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("texture mip energy > preserves linear light, normal directions, odd edges and supplied levels on the GPU", async () => {
    const resources = new GpuSceneResources();
    const output = createBuffer({ size: 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const pipeline = createComputePipeline({ file: "mip-probe.slang", entry: "main" });
    const rows: object[] = [], failures: string[] = [];
    async function check(name: string, tex: DataTexture, level: number, expected: number[]) {
        const source = resources.getTexture(tex)!;
        pipeline.dispatchThreads({ source, output: output.uav, level }, [1]);
        const actual = Array.from(new Float32Array(await output.read()));
        rows.push({ name, actual, expected });
        // One 8-bit sRGB re-encoding step near half intensity is about 0.006 in linear light.
        if (!actual.every((v, i) => Math.abs(v - expected[i]!) < 0.005)) failures.push(name);
    }
    try {
        const pair = new DataTexture(new Uint8Array([0, 255, 0, 0, 255, 0, 0, 255]), 2, 1);
        await check("linear pair", pair, 1, [0.5, 0.5, 0, 0.5]);
        pair.colorSpace = "srgb"; pair.needsUpdate = true;
        await check("sRGB pair", pair, 1, [0.5, 0.5, 0, 0.5]);
        await check("base unchanged", pair, 0, [0, 1, 0, 0]);
        for (const [w, h] of [[3, 1], [1, 3], [3, 3], [5, 3], [7, 5]] as const) {
            const bytes = new Uint8Array(w * h * 4 + 12).subarray(8, 8 + w * h * 4);
            for (let y = 0; y < h; ++y) for (let x = 0; x < w; ++x) {
                bytes.set([x === w - 1 ? 255 : 0, y === h - 1 ? 255 : 0, x + y === w + h - 2 ? 255 : 0, 255], (y * w + x) * 4);
            }
            const tex = new DataTexture(bytes, w, h);
            const level = Math.floor(Math.log2(Math.max(w, h)));
            const target = [1 / w, 1 / h, 1 / (w * h), 1];
            await check(`linear ${w}x${h}`, tex, level, target);
            tex.colorSpace = "srgb"; tex.needsUpdate = true;
            await check(`sRGB ${w}x${h}`, tex, level, target);
        }
        // Two unit normals (+X and +Y) average to a diagonal, not a vector of length 0.707.
        const normals = new DataTexture(new Uint8Array([255, 128, 128, 255, 128, 255, 128, 255]), 2, 1);
        await check("independent channels", normals, 1, [0.75, 0.75, 0.5, 1]);
        normals.mipContent = "normal";
        await check("unit diagonal", normals, 1, [0.5 + Math.SQRT1_2 / 2, 0.5 + Math.SQRT1_2 / 2, 0.5, 1]);
        await check("unchanged normal base", normals, 0, [1, 128 / 255, 128 / 255, 1]);
        expect(normals.clone().mipContent).toBe("normal");
        const version = normals.version;
        normals.mipContent = "normal";
        expect(() => { normals.mipContent = "other" as "normal"; }).toThrow("NV-ASSET-0001");
        expect(normals.version).toBe(version);
        const live = resources.getTexture(normals)!;
        normals.colorSpace = "srgb"; normals.needsUpdate = true;
        expect(() => resources.getTexture(normals)).toThrow("NV-ASSET-0001");
        expect(live.disposed).toBe(false);
        normals.generateMipmaps = false;
        await check("disabled mip generation: width, height, levels", normals, 0xffffffff, [2, 1, 1, 0]);
        normals.colorSpace = "linear"; normals.generateMipmaps = true; normals.mipContent = "channels";
        await check("restored independent channels", normals, 1, [0.75, 0.75, 0.5, 1]);
        const supplied = new DataTexture(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 255, 255]), 2, 1);
        supplied.mipLevels = 2; supplied.mipContent = "normal";
        await check("supplied level", supplied, 1, [1, 0, 1, 1]);
        writeFile(".nova/texture-mips.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { resources.dispose(); pipeline.dispose(); output.dispose(); }
});

it("texture mip energy > public generation supports nonzero offsets, normals and invalid inputs", () => {
    const pixels = new Uint8Array([0, 1, 2, 3, 0, 255, 0, 0, 255, 0, 0, 255, 17]).subarray(4, 12);
    const chain = buildMipChainRgba8(pixels, 2, 1, "srgb");
    expect(Array.from(chain)).toEqual([0, 255, 0, 0, 255, 0, 0, 255, 188, 188, 0, 128]);
    expect(Array.from(pixels)).toEqual([0, 255, 0, 0, 255, 0, 0, 255]);
    const normals = new Uint8Array([255, 128, 128, 255, 255, 128, 128, 255, 128, 255, 128, 255]);
    const last = buildMipChainRgba8(normals, 3, 1, "normal").slice(-4);
    expect(Array.from(last)).toEqual([241, 185, 128, 255]);
    for (const width of [0, 1.5, 3]) {
        let code = "";
        try { buildMipChainRgba8(pixels, width, 1, "linear"); } catch (e) { code = (e as { code: string }).code; }
        expect(code).toBe("NV-ASSET-0001");
    }
});

it("texture mip energy > rejects a truncated refresh, then accepts a corrected upload", () => {
    const resources = new GpuSceneResources();
    try {
        for (const [format, size] of [["rgba8", 84], ["bc7", 48], ["bc5", 48], ["bc4", 24]] as const) {
            const tex = new DataTexture(new Uint8Array(size), 4, 4, format);
            tex.mipLevels = 3;
            const first = resources.getTexture(tex)!;
            tex.data = new Uint8Array(size - 1); tex.needsUpdate = true;
            let code = "";
            try { resources.getTexture(tex); } catch (e) { code = (e as { code: string }).code; }
            expect(code).toBe("NV-ASSET-0001");
            expect(first.disposed).toBe(false);
            tex.data = new Uint8Array(size); tex.needsUpdate = true;
            const replacement = resources.getTexture(tex)!;
            expect(first.disposed).toBe(true);
            expect(resources.getTexture(tex) === replacement).toBe(true);
        }
    } finally { resources.dispose(); }
});
