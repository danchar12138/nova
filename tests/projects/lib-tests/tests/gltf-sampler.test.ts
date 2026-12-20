import { BufferUsage, createBuffer, createComputePipeline, GLTFLoader, Mesh, MeshPhysicalMaterial } from "nova";
import { readText, writeFile } from "nova/fs";
import { GpuSceneResources } from "nova/render/gpuscene";
import { expect, it } from "nova/test";

it("GLTFLoader sampler > preserves all six minification filters and explicit wrap axes", async () => {
    // Reuse a hand-authored numerical fixture, never add binary images to the engine.
    const template = JSON.parse(readText("assets/ext-textures.gltf"));
    const rows: object[] = [], failures: string[] = [];
    const resources = new GpuSceneResources();
    const pipeline = createComputePipeline({ file: "texture-levels.slang" });
    const output = createBuffer({ size: 32, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    try {
    for (const filter of [9728, 9729, 9984, 9985, 9986, 9987, null]) {
        for (const mag of [9728, 9729]) for (const compress of [false, true]) {
            const source = JSON.parse(JSON.stringify(template));
            source.samplers = [{ wrapS: 33071, wrapT: 33648, magFilter: mag, ...(filter === null ? {} : { minFilter: filter }) }];
            for (const tex of source.textures) tex.sampler = 0;
            source.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
            const file = `.nova/filter-${filter}-${mag}-${compress}.gltf`;
            writeFile(file, JSON.stringify(source));
            const loader = new GLTFLoader(); loader.compress = compress;
            const result = await loader.loadAsync(file);
            let material: MeshPhysicalMaterial | null = null;
            result.scene.traverse(o => { if (o instanceof Mesh) material = o.material as MeshPhysicalMaterial; });
            const texture = (material as MeshPhysicalMaterial | null)!.map!;
            const noMips = filter === 9728 || filter === 9729;
            const wantedMin = filter === 9728 || filter === 9984 || filter === 9986 ? "nearest" : "linear";
            const wantedMip = filter === 9984 || filter === 9985 ? "nearest" : "linear";
            const wantedMag = mag === 9728 ? "nearest" : "linear";
            const actual = [texture.wrapS, texture.wrapT, texture.minFilter, texture.magFilter, texture.mipFilter, texture.generateMipmaps, texture.mipLevels];
            const expected = ["clamp", "mirror", wantedMin, wantedMag, wantedMip, false, noMips ? 1 : Math.floor(Math.log2(Math.max(texture.width, texture.height))) + 1];
            pipeline.dispatchThreads({ source: resources.getTexture(texture), sampling: resources.getSampler(texture), output: output.uav }, [1]);
            const gpu = Array.from(new Float32Array(await output.read()));
            const expectedGpu = [texture.width, texture.height, noMips ? 1 : Math.floor(Math.log2(Math.max(texture.width, texture.height))) + 1, 0, ((0.2 + 0.055) / 1.055) ** 2.4, 0, 0, 1];
            rows.push({ filter, mag, compress, actual, expected, gpu, expectedGpu });
            if (!gpu.every((v, i) => Math.abs(v - expectedGpu[i]!) < 0.0005)) failures.push(`GPU ${filter}/${mag}/${compress}`);
            if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${filter}/${mag}/${compress}`);
        }
    }
    writeFile(".nova/gltf-sampler.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
    } finally { resources.dispose(); pipeline.dispose(); output.dispose(); }
});

it("GLTFLoader sampler > warns before incompatible extension samplers are packed", async () => {
    const source = JSON.parse(readText("assets/ext-textures.gltf"));
    source.samplers = [{ minFilter: 9987 }, { minFilter: 9728 }];
    source.textures[0].sampler = 0; source.textures[1].sampler = 1;
    writeFile(".nova/sampler-conflict.gltf", JSON.stringify(source));
    const result = await new GLTFLoader().loadAsync(".nova/sampler-conflict.gltf");
    expect(result.validation.some(d => d.code === "unsupported-extension" && d.message.includes("sampler"))).toBe(true);
    source.samplers[1].minFilter = 9987;
    writeFile(".nova/sampler-equivalent.gltf", JSON.stringify(source));
    const equivalent = await new GLTFLoader().loadAsync(".nova/sampler-equivalent.gltf");
    expect(equivalent.validation.some(d => d.message.includes("clearcoatNormalTexture"))).toBe(false);
    expect(equivalent.validation.some(d => d.code === "unsupported-extension" && d.message.includes("sampler"))).toBe(false);
    source.samplers[0].minFilter = 1234;
    writeFile(".nova/sampler-invalid.gltf", JSON.stringify(source));
    const invalid = await new GLTFLoader().loadAsync(".nova/sampler-invalid.gltf");
    expect(invalid.validation.some(d => d.code === "bad-texture" && d.message.includes("sampler"))).toBe(true);
});
