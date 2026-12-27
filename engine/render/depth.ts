import { BufferUsage, ComputePipeline, createBuffer, createComputePipeline, createTexture, GpuBuffer, GpuTexture, TextureUsage } from "../gpu";
import { Matrix4 } from "../math";
import { projectFrame } from "./frame";
import { NovaError } from "../errors";
import { FRAME_DATA_FLOATS } from "./gpuscene";

/** Reverse Z to positive axial meters, zero for sky. Includes oblique, shifted and parallel projections.
 * One dispatch. Pass the projection matrix or matching FrameData and a sampled depth32float or r32float image.
 * The optional output is caller-owned. Otherwise the returned r32float is reused until resize or dispose.
 * @effect 把深度缓冲还原为沿镜头轴向的米数，天空返回零。Recover distances in meters from camera depth, with zero for sky.
 * @example
 * const depth = new LinearDepth();
 * const meters = depth.run(cameraDepth, camera.projectionMatrix);
 * const visibility = ao.fromLinearDepth(meters, camera.projectionMatrix, frame);
 * depth.dispose();
 */
export class LinearDepth {
    private pipeline?: ComputePipeline;
    private target?: GpuTexture;
    private projectionData?: GpuBuffer;

    /** @internal Record without allocating any frame images. */
    prepare(): void {
        this.pipeline ??= createComputePipeline({ file: "nova/gtao_depth.slang", entry: "main", name: "nova linear depth" });
    }

    run(depth: GpuTexture, projection: Matrix4 | GpuBuffer, output?: GpuTexture): GpuTexture {
        const { width, height } = depth;
        if (depth.disposed || depth.depth !== 1 || depth.arrayLayers !== 1 || !(depth.usage & TextureUsage.Sampled) ||
            !["depth32float", "r32float"].includes(depth.format) ||
            (projection instanceof Matrix4 ? !projection.elements.every(v => Number.isFinite(Math.fround(v))) || !projection.determinant() :
                projection.disposed || projection.stride !== FRAME_DATA_FLOATS * 4 || !(projection.usage & BufferUsage.Storage)) ||
            (output && (output === depth || output.disposed || output.width !== width || output.height !== height || output.depth !== 1 ||
                output.arrayLayers !== 1 || output.format !== "r32float" || !(output.usage & TextureUsage.Storage))))
            throw new NovaError("NV-RENDER-0001", "LinearDepth requires sampled 2D reverse Z, invertible projection or FrameData and a distinct matching r32float storage target");
        this.prepare();
        if (!output) {
            if (!this.target || this.target.width !== width || this.target.height !== height || this.target.disposed) {
                this.target?.dispose();
                this.target = createTexture({ width, height, format: "r32float", usage: TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.CopySrc, name: "nova linear depth" });
            }
            output = this.target;
        }
        if (depth === output) throw new NovaError("NV-RENDER-0001", "LinearDepth cannot read its own output");
        let frame: GpuBuffer;
        if (projection instanceof Matrix4) {
            // The oblique fallback can reconstruct directly in view space with an identity view.
            const data = new Float32Array(FRAME_DATA_FLOATS), identity = new Matrix4();
            data.set(identity.elements);
            projectFrame(data, new Matrix4().copy(projection), identity, [0, 0], width, height);
            data.set([width, height, 1 / width, 1 / height], 84);
            this.projectionData ??= createBuffer({ size: data.byteLength, stride: data.byteLength,
                usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova depth projection" });
            this.projectionData.write(data);
            frame = this.projectionData;
        } else frame = projection;
        this.pipeline!.dispatchThreads({ frame, depth, output: output.uav, size: [width, height] }, [width, height]);
        return output;
    }

    dispose(): void {
        this.target?.dispose(); this.pipeline?.dispose(); this.projectionData?.dispose();
        this.target = this.pipeline = this.projectionData = undefined;
    }
}
