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

it("GLTFLoader sampler > keeps independent layer samplers and effective UV overrides", async () => {
    const source = JSON.parse(readText("assets/ext-textures.gltf"));
    source.samplers = [{ minFilter: 9987 }, { minFilter: 9728 }];
    source.textures[0].sampler = 0; source.textures[1].sampler = 1;
    const layers = source.materials[0].extensions;
    layers.KHR_materials_clearcoat.clearcoatRoughnessTexture.extensions.KHR_texture_transform = { texCoord: 1, rotation: 0.75 };
    layers.KHR_materials_iridescence = { iridescenceFactor: 1, iridescenceTexture: { index: 0, texCoord: 1 } };
    writeFile(".nova/sampler-conflict.gltf", JSON.stringify(source));
    const result = await new GLTFLoader().loadAsync(".nova/sampler-conflict.gltf");
    expect(result.validation.some(d => d.code === "unsupported-extension")).toBe(false);
    let found: Mesh | undefined;
    result.scene.traverse(o => { if (o instanceof Mesh) found = o; });
    if (!found) throw new Error("fixture has no mesh");
    const material = found.material as MeshPhysicalMaterial;
    const a = material.clearcoatMap!, b = material.clearcoatRoughnessMap!;
    expect([a.minFilter, a.channel, a.rotation]).toEqual(["linear", 0, 0.5]);
    expect([b.minFilter, b.channel, b.rotation, b.mipLevels]).toEqual(["nearest", 1, 0.75, 1]);
    expect([material.iridescenceMap!.channel, material.transmissionMap!.channel]).toEqual([1, 0]);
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


it("GLTFLoader sampler > diagnoses invalid sampler references and numeric modes without defaulting", async () => {
    const template = JSON.parse(readText("assets/ext-textures.gltf"));
    const cases: Array<{ name: string; sampler: unknown; table?: unknown }> = [];
    for (const value of [-1, -2, 1, 0.5, null, true, "0", 4294967296, 9007199254740991]) {
        cases.push({ name: `index-${JSON.stringify(value)}`, sampler: value, table: [{}] });
    }
    cases.push({ name: "missing-table", sampler: 0 });
    for (const table of [null, {}, "invalid", [null], [7], [[]]]) cases.push({ name: `table-${JSON.stringify(table)}`, sampler: 0, table });
    for (const [field, legal] of [["minFilter", 9728], ["magFilter", 9729], ["wrapS", 10497], ["wrapT", 33071]] as const) {
        for (const value of [null, true, String(legal), legal + 0.5, legal + 4294967296, -1, 1234]) {
            cases.push({ name: `${field}-${JSON.stringify(value)}`, sampler: 0, table: [{ [field]: value }] });
        }
    }
    const rows: object[] = [], failures: string[] = [];
    for (const [index, item] of cases.entries()) {
        const source = JSON.parse(JSON.stringify(template));
        source.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, emissiveTexture: { index: 1 } }];
        source.textures[0].sampler = item.sampler;
        if (item.table !== undefined) source.samplers = item.table;
        const file = `.nova/invalid-sampler-${index}.gltf`;
        writeFile(file, JSON.stringify(source));
        try {
            const result = await new GLTFLoader().loadAsync(file);
            let found: Mesh | undefined;
            result.scene.traverse(o => { if (o instanceof Mesh) found = o; });
            if (!found) throw new Error("fixture has no mesh");
            const material = found.material as MeshPhysicalMaterial;
            const diagnosed = result.validation.some(d => d.code === "bad-texture" && d.message.includes("sampler"));
            const passed = diagnosed && material.map === null && material.emissiveMap !== null;
            rows.push({ name: item.name, diagnosed, rejected: material.map === null, unaffected: material.emissiveMap !== null, passed });
            if (!passed) failures.push(item.name);
        } catch (error) { rows.push({ name: item.name, error: String(error) }); failures.push(item.name); }
    }
    writeFile(".nova/gltf-sampler-invalid.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
});

it("GLTFLoader sampler > keeps valid texture inputs when another input has an invalid sampler", async () => {
    const source = JSON.parse(readText("assets/ext-textures.gltf"));
    source.textures[0].sampler = -1;
    writeFile(".nova/sampler-partial.gltf", JSON.stringify(source));
    const result = await new GLTFLoader().loadAsync(".nova/sampler-partial.gltf");
    let found: Mesh | undefined;
    result.scene.traverse(o => { if (o instanceof Mesh) found = o; });
    if (!found) throw new Error("fixture has no mesh");
    const material = found.material as MeshPhysicalMaterial;
    expect(result.validation.some(d => d.code === "bad-texture" && d.message.includes("sampler"))).toBe(true);
    expect(material.clearcoatMap).toBe(null);
    expect(material.clearcoatRoughnessMap !== null).toBe(true);
    expect(material.clearcoatNormalMap).toBe(null);
    expect(material.sheenColorMap !== null).toBe(true);
});


it("GLTFLoader UV > preserves texCoord and the texture transform override per material slot", async () => {
    const source = JSON.parse(readText("assets/ext-textures.gltf"));
    source.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 1 } }, emissiveTexture: { index: 0, texCoord: 0 } }];
    for (const override of [null, 0, 1]) {
        const info = source.materials[0].pbrMetallicRoughness.baseColorTexture;
        if (override !== null) info.extensions = { KHR_texture_transform: { texCoord: override, offset: [0.125, 0.25] } };
        const file = `.nova/uv-import-${override}.gltf`; writeFile(file, JSON.stringify(source));
        const result = await new GLTFLoader().loadAsync(file);
        let mesh: Mesh | undefined; result.scene.traverse(o => { if (o instanceof Mesh) mesh = o; });
        if (!mesh) throw new Error("fixture has no mesh");
        const material = mesh.material as MeshPhysicalMaterial;
        expect(material.map!.channel).toBe(override ?? 1);
        expect(material.emissiveMap!.channel).toBe(0);
        expect(material.map === material.emissiveMap).toBe(false);
        expect(material.map!.clone().channel).toBe(override ?? 1);
        expect(material.map!.offset).toEqual(override === null ? [0,0] : [0.125,0.25]);
    }
});
