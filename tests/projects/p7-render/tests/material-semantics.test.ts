import { BufferUsage, Color, DataTexture, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, createBuffer, createComputePipeline } from "nova";
import { GpuSceneResources, MATERIAL_FLOATS } from "nova/render/gpuscene";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

function tex(g: number[], b: number[]): DataTexture {
    const data = new Float32Array(g.length * 4);
    for (let i = 0; i < g.length; i++) data.set([0, g[i]!, b[i]!, 1], i * 4);
    const t = new DataTexture(data, g.length === 4 ? 2 : 1, g.length === 4 ? 2 : 1, "rgba32f");
    t.magFilter = t.minFilter = "nearest"; t.generateMipmaps = false; return t;
}

it("material semantics > samples independent channels, samplers and UV transforms on the GPU", async () => {
    const rows: Array<{ name: string; rough: DataTexture | null; metal: DataTexture | null; uv: number[]; expected: number[] }> = [];
    const add = (name: string, rough: DataTexture | null, metal: DataTexture | null, expected: number[], uv = [0.125, 0.125]) => rows.push({ name, rough, metal, uv, expected });
    add("none", null, null, [0.6, 0.8]);
    add("rough-only", tex([0.25], [0.125]), null, [0.15, 0.8]);
    add("metal-only", null, tex([0.125], [0.75]), [0.6, 0.6]);
    add("separate", tex([0.25], [0.125]), tex([0.125], [0.75]), [0.15, 0.6]);
    const shared = tex([0.25], [0.75]); add("shared", shared, shared, [0.15, 0.6]);
    const rough = () => tex([0.1, 0.2, 0.3, 0.4], [0.9, 0.9, 0.9, 0.9]);
    const metal = () => tex([0.95, 0.95, 0.95, 0.95], [0.15, 0.35, 0.55, 0.75]);
    const r = rough(), m = metal(); r.repeat = [2, 1]; r.offset = [0.5, 0]; m.repeat = [1, 2]; m.offset = [0, 0.5];
    add("independent-uv", r, m, [0.12, 0.44]);
    const rotated = metal(); rotated.rotation = Math.PI / 2; rotated.offset = [0.75, 0.25];
    add("rotated-metal", rough(), rotated, [0.06, 0.28]);
    const clamped = metal(); clamped.wrapS = clamped.wrapT = "clamp";
    add("clamp-metal", rough(), clamped, [0.12, 0.12], [-0.125, 0.125]);
    const resources = new GpuSceneResources(), packed = new Float32Array(rows.length * MATERIAL_FLOATS), uvs = new Float32Array(rows.length * 4);
    const materials = createBuffer({ size: packed.byteLength, stride: MATERIAL_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst });
    const coordinates = createBuffer({ size: uvs.byteLength, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst });
    const output = createBuffer({ size: rows.length * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const pipeline = createComputePipeline({ file: "material-semantics-probe.slang", entry: "main", defines: ["NOVA_NORMAL_SCALE_XY", "NOVA_INDEPENDENT_METALNESS_MAP"] });
    try {
        rows.forEach((row, i) => {
            const material = new MeshPhysicalMaterial({ roughness: 0.6, metalness: 0.8 }); material.roughnessMap = row.rough; material.metalnessMap = row.metal;
            material.normalScale.set(2, -3); resources.packMaterial(material, packed, new Uint32Array(packed.buffer), i, false); uvs.set(row.uv, i * 4);
        });
        materials.write(new Uint8Array(packed.buffer)); coordinates.write(new Uint8Array(uvs.buffer));
        pipeline.dispatchThreads({ materials, uvs: coordinates, output: output.uav }, [rows.length]);
        const actual = new Float32Array(await output.read()); const captures: object[] = [], failed: string[] = [];
        rows.forEach((row, i) => {
            const values = Array.from(actual.subarray(i * 4, i * 4 + 4)), expected = [...row.expected, 2, -3];
            if (values.some((value, k) => !Number.isFinite(value) || Math.abs(value - expected[k]!) > 2e-6)) failed.push(row.name);
            captures.push({ name: row.name, values, expected });
        });
        writeFile(".nova/material-semantics-probes.json", JSON.stringify({ schema: 1, cases: captures })); expect(failed).toEqual([]);
    } finally { pipeline.dispose(); materials.dispose(); coordinates.dispose(); output.dispose(); resources.dispose(); }
});

function half(bits: number): number {
    const sign = bits & 32768 ? -1 : 1, e = (bits >>> 10) & 31, f = bits & 1023;
    return sign * (e === 0 ? f * 2 ** -24 : e === 31 ? f ? NaN : Infinity : (1 + f / 1024) * 2 ** (e - 15));
}
async function capture(mode: "raster" | "hybrid" | "pt" | "reference", kind: string, canonical: boolean, forward: boolean): Promise<number[]> {
    const renderer = new Renderer({ width: 16, height: 16, present: false }); renderer.mode = mode; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.z = 0.25;
    const material = new MeshPhysicalMaterial({ color: new Color(0.7, 0.5, 0.3), roughness: 0.6, metalness: 0.8 }); material.transparent = forward;
    if (kind === "normal-xy") {
        material.metalness = 0; material.specularIntensity = 0;
        material.normalMap = new DataTexture(new Float32Array([0.75, canonical ? 0.5 : 0.75, 1, 1]), 1, 1, "rgba32f");
        material.normalScale.set(1, canonical ? 1 : 0);
    } else if (canonical) {
        const packed = tex([kind === "metal-only" ? 1 : 0.25], [kind === "rough-only" ? 1 : 0.75]); material.roughnessMap = material.metalnessMap = packed;
    } else {
        material.roughnessMap = kind === "metal-only" ? null : tex([0.25], [0.125]); material.metalnessMap = kind === "rough-only" ? null : tex([0.125], [0.75]);
    }
    const receiver = new Mesh(new PlaneGeometry(2, 2), material), lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.z = 2; scene.add(receiver, lamp);
    try {
        renderer.render(scene, camera); const image = await renderer.sceneColor.read(); expect(image.format).toBe("RGBA16_FLOAT");
        const data = new DataView(image.data), result: number[] = [];
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let c = 0; c < 3; c++) result.push(half(data.getUint16(y * image.rowPitch + x * 8 + c * 2, true)));
        return result;
    } finally { renderer.dispose(); }
}

it("material semantics > preserves equivalent authored materials in four modes and the forward pass", async () => {
    const rows: object[] = [], failed: string[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) for (const forward of mode === "raster" ? [false, true] : [false]) {
        for (const kind of ["normal-xy", "separate", "rough-only", "metal-only"]) {
            const actual = await capture(mode, kind, false, forward), canonical = await capture(mode, kind, true, forward);
            let worst = 0; const name = `${mode}/${forward ? "forward" : "opaque"}/${kind}`;
            for (let i = 0; i < actual.length; i++) {
                const delta = Math.abs(actual[i]! - canonical[i]!); worst = Math.max(worst, delta);
                if (!Number.isFinite(actual[i]!) || !Number.isFinite(canonical[i]!) || delta > 2e-3 * Math.max(1, Math.abs(canonical[i]!))) failed.push(name);
            }
            if (Math.max(...canonical) < 1e-4) failed.push(name);
            rows.push({ name, mode, forward, kind, actual, canonical, worst });
            writeFile(".nova/material-semantics-images.json", JSON.stringify({ schema: 1, width: 16, height: 16, cases: rows }));
        }
    }
    expect(Array.from(new Set(failed))).toEqual([]);
});
