// Immediate-mode debug lines. Collect lines during the frame, then draw them into a texture:
//
//   const dbg = new DebugDraw();
//   onFrame(() => {
//       dbg.axes([0, 0, 0], 1);
//       dbg.box([-1, -1, -1], [1, 1, 1], [1, 1, 0, 1]);
//       graph.execute();                 // fills `canvas`
//       dbg.render(canvas, viewProj);    // lines of this frame, then cleared
//   });
//
// Without a view-projection matrix the x and y of every point are pixel positions (z is ignored).

import { BufferUsage, ComputePipeline, GpuBuffer, GpuTexture } from "./gpu";
import { NovaError } from "./errors";

/** A point in world space (metres) or, without a camera, `[x, y]` in pixels. */
export type Point = readonly [number, number, number?];
/** Linear RGBA, each 0..1. */
export type Rgba = readonly [number, number, number, number];

const floatsPerLine = 12;

/** Draw debug lines, boxes and spheres (调试线框) with a compute shader. Supply the bounds explicitly. Call dispose() when done.
 * @example const draw = new DebugDraw({ maxLines: 32 });
 */
export class DebugDraw {
    private readonly data: Float32Array;
    private readonly buffer: GpuBuffer;
    private readonly pipeline: ComputePipeline;
    private count = 0;

    /** @param options.maxLines capacity per frame (default 16384); extra lines are dropped with a warning. */
    constructor(options: { maxLines?: number } = {}) {
        const maxLines = options.maxLines ?? 16384;
        this.data = new Float32Array(maxLines * floatsPerLine);
        this.buffer = new GpuBuffer({ size: maxLines * floatsPerLine * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, stride: 16, name: "debug lines" });
        this.pipeline = new ComputePipeline({ file: "debugdraw.slang", name: "debugdraw" });
    }

    /** Number of lines collected since the last render() or clear(). */
    get lineCount(): number {
        return this.count;
    }

    /** Adds a line from `a` to `b`.
     * @effect 渲染时在两点之间画一条直线。Draw a straight line between two points during rendering.
     */
    line(a: Point, b: Point, color: Rgba = [1, 1, 1, 1]): void {
        if ((this.count + 1) * floatsPerLine > this.data.length) {
            throw new NovaError("NV-GPU-0007", `DebugDraw: more than ${this.data.length / floatsPerLine} lines in one frame; raise options.maxLines`);
        }
        const o = this.count++ * floatsPerLine;
        this.data.set([a[0], a[1], a[2] ?? 0, 0, b[0], b[1], b[2] ?? 0, 0, color[0], color[1], color[2], color[3]], o);
    }

    /** Adds the 12 edges of an axis-aligned box. */
    box(min: Point, max: Point, color: Rgba = [1, 1, 1, 1]): void {
        const [x0, y0, z0] = [min[0], min[1], min[2] ?? 0];
        const [x1, y1, z1] = [max[0], max[1], max[2] ?? 0];
        const c: Point[] = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
        const edges = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]] as const;
        for (const [i, j] of edges) this.line(c[i]!, c[j]!, color);
    }

    /**
     * Adds a wireframe sphere: three great circles (in the xy, yz and xz planes) of `segments` lines each.
     * @param center centre in world space (metres) or `[x, y]` in pixels.
     * @param radius metres (pixels without a camera).
     */
    sphere(center: Point, radius: number, color: Rgba = [1, 1, 1, 1], segments = 24): void {
        const [cx, cy, cz] = [center[0], center[1], center[2] ?? 0];
        const n = Math.max(3, Math.floor(segments));
        for (let i = 0; i < n; i++) {
            const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
            const [c0, s0, c1, s1] = [Math.cos(a0) * radius, Math.sin(a0) * radius, Math.cos(a1) * radius, Math.sin(a1) * radius];
            this.line([cx + c0, cy + s0, cz], [cx + c1, cy + s1, cz], color);
            this.line([cx, cy + c0, cz + s0], [cx, cy + c1, cz + s1], color);
            this.line([cx + c0, cy, cz + s0], [cx + c1, cy, cz + s1], color);
        }
    }

    /** Draw coordinate axes (三色坐标轴) of length `size` from `origin` along +x (red), +y (green) and +z (blue).
     *
     * @effect 从指定位置伸出的红、绿、蓝三条线分别标出三维场景中 X、Y、Z 轴的正方向。Red, green and blue lines from the chosen point mark the positive X, Y and Z directions in the scene.
     */
    axes(origin: Point, size = 1): void {
        const [x, y, z] = [origin[0], origin[1], origin[2] ?? 0];
        this.line([x, y, z], [x + size, y, z], [1, 0, 0, 1]);
        this.line([x, y, z], [x, y + size, z], [0, 1, 0, 1]);
        this.line([x, y, z], [x, y, z + size], [0, 0.4, 1, 1]);
    }

    /** Drops all collected lines. */
    clear(): void {
        this.count = 0;
    }

    /**
     * Draws the collected lines into `target` (needs `TextureUsage.Storage`) and clears the list.
     * @param viewProj column-major 4x4 view-projection matrix (16 numbers, Three.js `elements` order); omit for pixel coordinates.
     */
    render(target: GpuTexture, viewProj?: readonly number[]): void {
        if (this.count === 0) return;
        if (viewProj && viewProj.length !== 16) throw new NovaError("NV-GPU-0007", `DebugDraw.render: viewProj needs 16 numbers, got ${viewProj.length}`);
        this.buffer.write(this.data.subarray(0, this.count * floatsPerLine));
        const m = viewProj ?? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        this.pipeline.dispatchThreads(
            {
                lines: this.buffer,
                target: target.uav,
                size: [target.width, target.height],
                count: this.count,
                useCamera: viewProj ? 1 : 0,
                c0: m.slice(0, 4),
                c1: m.slice(4, 8),
                c2: m.slice(8, 12),
                c3: m.slice(12, 16),
            },
            [this.count],
        );
        this.count = 0;
    }

    /** Releases the GPU resources. */
    dispose(): void {
        this.buffer.dispose();
        this.pipeline.dispose();
    }
}
