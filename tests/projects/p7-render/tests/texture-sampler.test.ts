import { BufferUsage, TextureUsage, createTexture, DataTexture, createBuffer, createComputePipeline, createSampler, type GpuSampler, type SamplerDesc } from "nova";
import { GpuSceneResources } from "nova/render/gpuscene";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("texture sampler > honors independent wrap, minification and magnification", async () => {
    const resources = new GpuSceneResources();
    const output = createBuffer({ size: 32, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const pipeline = createComputePipeline({ file: "sampler-probe.slang", entry: "main" });
    const tex = new DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), 2, 2);
    tex.generateMipmaps = false; tex.magFilter = tex.minFilter = "nearest";
    const rows: object[] = [], failures: string[] = [], owned: GpuSampler[] = [];
    async function sample(label: string, t: DataTexture, uv: number[], gradient: number, expected: number[], lod = 0, fromGrad = true, sampler?: GpuSampler) {
        pipeline.dispatchThreads({ source: resources.getTexture(t)!, sampling: sampler ?? resources.getSampler(t), output: output.uav, uv: [...uv, 0], gradient, lod }, [1]);
        const values = new Float32Array(await output.read()), actual = Array.from(values.subarray(fromGrad ? 4 : 0, fromGrad ? 8 : 4));
        rows.push({ label, actual, expected });
        if (!actual.every((v, i) => Math.abs(v - expected[i]!) < 0.003)) failures.push(label);
    }
    try {
        tex.wrapS = "clamp"; tex.wrapT = "repeat";
        await sample("T repeat", tex, [.25, 1.25], .01, [1, 0, 0, 1]);
        await sample("S clamp", tex, [1.25, .25], .01, [0, 1, 0, 1]);
        tex.wrapT = "mirror";
        await sample("T mirror", tex, [.25, 1.75], .01, [1, 0, 0, 1]);
        await sample("negative T mirror", tex, [.25, -.25], .01, [1, 0, 0, 1]);
        tex.wrapS = "repeat"; tex.wrapT = "clamp";
        await sample("S repeat", tex, [1.25, .25], .01, [1, 0, 0, 1]);
        await sample("T clamp", tex, [.25, 1.25], .01, [0, 0, 1, 1]);
        const bytes = new Uint8Array(8 * 8 * 4);
        for (let i = 0; i < 64; ++i) bytes.set([i % 2 ? 255 : 0, 0, 0, 255], i * 4);
        const stripe = new DataTexture(bytes, 8, 8); stripe.generateMipmaps = false;
        stripe.anisotropy = 1; stripe.magFilter = "linear"; stripe.minFilter = "nearest";
        await sample("mag linear", stripe, [.125, .0625], .01, [.5, 0, 0, 1]);
        await sample("min nearest", stripe, [.125, .0625], .25, [1, 0, 0, 1]);
        stripe.magFilter = "nearest"; stripe.minFilter = "linear";
        await sample("mag nearest", stripe, [.125, .0625], .01, [1, 0, 0, 1]);
        await sample("min linear", stripe, [.125, .0625], .25, [.5, 0, 0, 1]);
        const legacyLinear = createSampler({ filter: "linear", address: "repeat" }); owned.push(legacyLinear);
        const legacyNearest = createSampler({ filter: "nearest", address: "repeat" }); owned.push(legacyNearest);
        const override = createSampler({ filter: "nearest", minFilter: "linear", magFilter: "nearest", address: "clamp", addressU: "repeat" }); owned.push(override);
        await sample("legacy linear", stripe, [.125, .0625], .01, [.5, 0, 0, 1], 0, true, legacyLinear);
        await sample("legacy nearest", stripe, [.125, .0625], .25, [1, 0, 0, 1], 0, true, legacyNearest);
        await sample("override min", stripe, [.125, .0625], .25, [.5, 0, 0, 1], 0, true, override);
        await sample("override mag", stripe, [.125, .0625], .01, [1, 0, 0, 1], 0, true, override);
        const chain = new Uint8Array(20);
        for (let i = 0; i < 4; ++i) chain[i * 4 + 3] = 255;
        chain.set([255, 255, 255, 255], 16);
        const mipped = new DataTexture(chain, 2, 2); mipped.mipLevels = 2;
        mipped.minFilter = mipped.magFilter = "nearest";
        const first = resources.getSampler(mipped);
        await sample("linear mip", mipped, [.5, .5], .01, [.5, .5, .5, 1], .5, false);
        mipped.mipFilter = "nearest";
        expect(resources.getSampler(mipped) === first).toBe(false);
        await sample("nearest mip", mipped, [.5, .5], .01, [1, 1, 1, 1], .5, false);
        expect(mipped.clone().mipFilter).toBe("nearest");
        mipped.mipFilter = "linear";
        expect(resources.getSampler(mipped) === first).toBe(true);
        writeFile(".nova/texture-sampler.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { for (const sampler of owned) sampler.dispose(); resources.dispose(); pipeline.dispose(); output.dispose(); }
});

it("texture sampler > rejects invalid native filter, address and anisotropy requests", () => {
    const cases = [
        { filter: "unknown" }, { address: "unknown" }, { minFilter: "unknown" }, { magFilter: "unknown" }, { mipFilter: "unknown" },
        { addressU: "unknown" }, { addressV: "unknown" }, { addressW: "unknown" },
        { maxAnisotropy: 0 }, { maxAnisotropy: 17 }, { maxAnisotropy: NaN }, { maxAnisotropy: Infinity },
    ];
    for (const request of cases) {
        let code = "";
        try { const sampler = createSampler(request as SamplerDesc); sampler.dispose(); } catch (e) { code = (e as { code: string }).code; }
        expect(code).toBe("NV-GPU-0007");
    }
});

it("texture sampler > honors volume W independently of U and V", async () => {
    const source = createTexture({ width: 1, height: 2, depth: 2, usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const output = createBuffer({ size: 32, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const pipeline = createComputePipeline({ file: "sampler-probe.slang", entry: "main", defines: ["NOVA_SAMPLER_VOLUME"] });
    const observations: object[] = [];
    try {
        const pixels = new Uint8Array(28);
        for (const offset of [0, 8]) pixels.set([255, 0, 0, 255], offset);
        for (const offset of [16, 24]) pixels.set([0, 0, 255, 255], offset);
        source.write(pixels, { rowPitch: 8 });
        for (const [bytes, options] of [[pixels.slice(0, 27), { rowPitch: 8 }], [pixels, { mip: 1 }],
            [pixels, { layer: 1 }], [pixels, { rowPitch: 3 }]] as const) {
            let code = "";
            try { source.write(bytes, options); } catch (e) { code = (e as { code: string }).code; }
            expect(code).toBe("NV-GPU-0007");
        }
        for (const [addressW, z, expected] of [["repeat", 1.25, [1, 0, 0, 1]], ["clamp", 1.25, [0, 0, 1, 1]], ["mirror", 1.75, [1, 0, 0, 1]]] as const) {
            const sampling = createSampler({ filter: "nearest", address: "clamp", addressW });
            try {
                pipeline.dispatchThreads({ source, sampling, output: output.uav, uv: [3, -3, z], gradient: .01, lod: 0 }, [1]);
                const actual = Array.from(new Float32Array(await output.read()).slice(0, 4));
                observations.push({ addressW, z, actual, expected });
                expect(actual).toEqual([...expected]);
            } finally { sampling.dispose(); }
        }
        writeFile(".nova/volume-sampler.json", JSON.stringify(observations));
    } finally { source.dispose(); pipeline.dispose(); output.dispose(); }
});
