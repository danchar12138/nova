import {
    BufferUsage, createBuffer, createComputePipeline, createTexture, DefaultGpuTextureFormat,
    GpuFormatRoles, GraphicsPipeline, isGpuTextureFormat, MaxGpuParamBytes, TextureUsage,
    type GraphicsPipelineDesc, type TextureDesc,
} from "nova";
import { native, type TextureDesc as NativeTextureDesc } from "nova-native";
import { expect, it } from "nova/test";

// Compile-time checks are included by engine/tsconfig.json. No device or shader needed.
function checkFormats(): void {
    const depth: TextureDesc = { width: 1, height: 1, format: "depth32float" };
    const raw: NativeTextureDesc = depth;
    // @ts-expect-error This abbreviation is not a Nova format.
    depth.format = "d32float";
    // @ts-expect-error Raw bindings must enforce the same vocabulary.
    raw.format = "d32float";
    // @ts-expect-error Object literals passed directly must also be checked.
    createTexture({ width: 1, height: 1, format: "d32float" });
    const raster: GraphicsPipelineDesc = { file: "test.slang", vertexEntry: "vs", pixelEntry: "ps", depthFormat: "depth32float" };
    // @ts-expect-error Color and depth attachments have different roles.
    raster.depthFormat = "rgba8unorm";
    // @ts-expect-error No fallback to Less.
    raster.depthCompare = "lequal";
    // @ts-expect-error Unknown render target format.
    raster.colorFormats = ["rgba8"];
    // @ts-expect-error Block-compressed textures cannot be color targets.
    raster.colorFormats = ["bc1unorm"];
    // @ts-expect-error Reject depth attachments in color slots on direct construction.
    new GraphicsPipeline({ ...raster, colorFormats: ["depth32float"] });
}

it("gpu-contract > checks exact dynamic names before allocation", () => {
    expect(GpuFormatRoles.depth32float).toBe("Depth");
    expect(isGpuTextureFormat(DefaultGpuTextureFormat)).toBe(true);
    expect(MaxGpuParamBytes).toBe(128);
    for (const value of ["d32float", "D32", "toString", ""]) {
        expect(isGpuTextureFormat(value)).toBe(false);
        expect(() => createTexture({ width: 1, height: 1, format: value })).toThrow("depth32float");
    }
});

const file = "gpu-contract.slang";

it("gpu-contract > checks the raw native format and pipeline fields before shader compilation", () => {
    const depth = createTexture({ width: 2, height: 2, format: "depth32float", usage: TextureUsage.DepthStencil });
    try { expect(depth.format).toBe("depth32float"); } finally { depth.dispose(); }
    // @ts-expect-error Simulate a JS caller bypassing the public wrapper.
    expect(() => native.gpuCreateTexture({ format: "d32float" })).toThrow(/TextureDesc.format.*d32float.*depth32float/);
    const raster = { file: "missing.slang", vertexEntry: "vs", pixelEntry: "ps" };
    // @ts-expect-error Dynamic input must fail before trying to open missing.slang.
    expect(() => native.gpuCreateGraphicsPipeline({ ...raster, depthFormat: "d32float" })).toThrow(/depthFormat.*depth32float/);
    // @ts-expect-error Unknown comparison functions must never silently select Less.
    expect(() => native.gpuCreateGraphicsPipeline({ ...raster, depthCompare: "lequal" })).toThrow(/depthCompare.*lequal.*lessequal/);
    // @ts-expect-error Reject swapped attachment roles.
    expect(() => native.gpuCreateGraphicsPipeline({ ...raster, colorFormats: ["depth16"] })).toThrow(/colorFormats\[0\].*depth16.*rgba8unorm/);
    // @ts-expect-error No silent default culling or blending for unknown inputs.
    expect(() => native.gpuCreateGraphicsPipeline({ ...raster, cull: "both" })).toThrow(/cull.*both.*back/);
    // @ts-expect-error No silent default blending.
    expect(() => native.gpuCreateGraphicsPipeline({ ...raster, blend: "add" })).toThrow(/blend.*add.*additive/);
    // @ts-expect-error Raw sampler settings also have a closed vocabulary.
    expect(() => native.gpuCreateSampler({ addressV: "wrap" })).toThrow(/addressV.*wrap.*repeat/);
});

it("gpu-contract > rejects an oversized reflected b0 at pipeline creation", () => {
    expect(() => createComputePipeline({ file, defines: ["ROWS=8"] }).dispose())
        .toThrow(/gpu-contract.slang.*main.*b0.*values.*144 bytes.*128 bytes.*DescriptorHandle<StructuredBuffer/);
});

it("gpu-contract > rejects an oversized raster b0 before drawing", () => {
    const desc = { file, vertexEntry: "vsMain", pixelEntry: "psMain", defines: ["ROWS=8"] };
    expect(() => new GraphicsPipeline(desc).dispose())
        .toThrow(/gpu-contract.slang.*vsMain.*psMain.*b0.*values.*144 bytes.*128 bytes.*GpuBuffer/);
});

it("gpu-contract > accepts exactly 128 bytes and checks every raw submission path", async () => {
    const pipeline = createComputePipeline({ file, defines: ["ROWS=7"] });
    const output = createBuffer({ size: 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    try {
        expect(JSON.parse(native.gpuPipelineInfo(pipeline.id).layoutJson!).size).toBe(MaxGpuParamBytes);
        const over = new Uint8Array(MaxGpuParamBytes + 1);
        expect(() => native.gpuDispatch(pipeline.id, over, 1, 1, 1, [], [])).toThrow(/dispatch:.*129 bytes.*128 bytes.*GpuBuffer/);
        expect(() => native.gpuDispatchIndirect(pipeline.id, over, output.id, 0, [], [])).toThrow(/dispatchIndirect:.*129 bytes.*128 bytes.*GpuBuffer/);
        const raster = new GraphicsPipeline({ file, vertexEntry: "vsMain", pixelEntry: "psMain", defines: ["ROWS=7"] });
        try {
            expect(() => native.gpuDraw({ pipeline: raster.id }, over)).toThrow(/draw:.*129 bytes.*128 bytes.*GpuBuffer/);
        } finally { raster.dispose(); }
        pipeline.dispatch({ output: output.uav, values: Array.from({ length: 7 }, (_, i) => [5, 0, 0, i]) }, [1]);
        expect(new Uint32Array(await output.read())[0]).toBe(11);
    } finally { output.dispose(); pipeline.dispose(); }
});

it("gpu-contract > reads large data through a structured buffer handle", async () => {
    const pipeline = createComputePipeline({ file, defines: ["LARGE_BUFFER=1"] });
    const data = Uint32Array.from({ length: 36 }, (_, i) => i + 1);
    const source = createBuffer({ size: data.byteLength, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst });
    const output = createBuffer({ size: 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    try {
        expect(data.byteLength).toBeGreaterThan(MaxGpuParamBytes);
        source.write(data);
        pipeline.dispatch({ output: output.uav, source }, [1]);
        expect(new Uint32Array(await output.read())[0]).toBe(37);
    } finally { output.dispose(); source.dispose(); pipeline.dispose(); }
});
