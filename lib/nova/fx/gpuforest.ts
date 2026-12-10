import { NovaError } from "../errors";
import { BufferUsage, createBuffer, createComputePipeline, createGraphicsPipeline, type GpuTexture } from "../gpu";
import { Matrix4 } from "../math";
import type { PerspectiveCamera } from "../scene/camera";

/** Parameters for a square GPU-resident forest. Distance fields are meters. */
export interface GPUForestOptions {
    size: number;
    tilesPerSide: number;
    treesPerTile: number;
    visibleCapacity: number;
    nearDistance: number;
    farDistance: number;
    seed?: number;
}

/** Number of generated and distance/frustum-visible trees. Visible totals can exceed the draw capacity and are reported before truncation. */
export interface GPUForestStats { near: number; far: number; generated: number }

/**
 * Draws a tiled GPU-generated forest into a dedicated RGBA8 target with reverse-Z depth. Instances are cached on the GPU in 12 bytes each.
 * @example
 * const forest = new GPUForest({ size: 4000, tilesPerSide: 50, treesPerTile: 4000,
 *     visibleCapacity: 600000, nearDistance: 70, farDistance: 1500 });
 * onFrame(() => { forest.draw(camera, color, depth, time.elapsed); present(color); });
 * onDispose(() => forest.dispose());
 */
export class GPUForest {
    private readonly placement;
    private readonly visible;
    private readonly args;
    private readonly counters;
    private readonly camera;
    private readonly cameraData = new Float32Array(20);
    private readonly tiles;
    private readonly tileList: Uint32Array;
    private readonly generate;
    private readonly reset;
    private readonly cull;
    private readonly argsPipeline;
    private readonly raster;
    private readonly viewProj = new Matrix4();
    private readonly options: GPUForestOptions;
    private initializedTiles = 0;
    private readonly totalTiles: number;

    constructor(options: GPUForestOptions) {
        const { size, tilesPerSide, treesPerTile, nearDistance, farDistance, visibleCapacity } = options;
        this.totalTiles = tilesPerSide**2;
        const trees = this.totalTiles*treesPerTile;
        if (!(size > 0 && size <= 32000 && Number.isInteger(tilesPerSide) && tilesPerSide > 0 && tilesPerSide <= 128 &&
            Number.isInteger(treesPerTile) && treesPerTile > 0 && treesPerTile <= 10000 && trees <= 16_000_000 &&
            Number.isInteger(visibleCapacity) && visibleCapacity > 0 && visibleCapacity <= trees && nearDistance > 0 && farDistance >= nearDistance)) {
            throw new NovaError("NV-ASSET-0001", "Invalid GPU forest size, tile dimensions, ranges or draw capacity");
        }
        this.options = { ...options };
        const buffer = (name: string, count: number, stride: number, usage: number = 0) =>
            createBuffer({ name, size: count*stride, stride, usage: BufferUsage.Storage | usage });
        this.placement = buffer("forest GPU placement", trees, 12);
        this.visible = buffer("forest visible LODs", 2*visibleCapacity, 4);
        this.args = buffer("forest indirect LOD draws", 2, 16, BufferUsage.Indirect);
        this.counters = buffer("forest counters", 3, 4, BufferUsage.CopySrc | BufferUsage.CopyDst);
        this.camera = buffer("forest camera", 1, 80, BufferUsage.CopyDst);
        this.counters.write(new Uint32Array(3));
        this.tiles = buffer("forest active tile indices", this.totalTiles, 4, BufferUsage.CopyDst);
        this.tileList = new Uint32Array(this.totalTiles);
        const file = "nova/forest.slang";
        this.generate = createComputePipeline({ file, entry: "generate", name: "forest placement" });
        this.reset = createComputePipeline({ file, entry: "reset", name: "forest counter reset" });
        this.cull = createComputePipeline({ file, entry: "cull", name: "forest frustum and LOD" });
        this.argsPipeline = createComputePipeline({ file, entry: "indirectArgs", name: "forest indirect arguments" });
        this.raster = createGraphicsPipeline({ file, vertexEntry: "forestVertex", pixelEntry: "forestPixel", cull: "none",
            colorFormats: ["rgba8unorm"], depthFormat: "depth32float", depthTest: true, depthWrite: true, depthCompare: "greater" });
    }

    /** Populates a bounded batch of tiles, culls generated tiles and draws both LODs. */
    draw(camera: PerspectiveCamera, color: GpuTexture, depth: GpuTexture, timeSec: number): void {
        const o = this.options;
        const tileCount = Math.min(this.totalTiles - this.initializedTiles, Math.max(1, Math.floor(250000/o.treesPerTile)));
        if (tileCount > 0) {
            this.generate.dispatchThreads({ placement: this.placement.uav, counters: this.counters.uav,
                worldSize: o.size, grid: o.tilesPerSide, perTile: o.treesPerTile,
                firstTile: this.initializedTiles, tileCount, seed: (o.seed ?? 1) >>> 0 }, [tileCount*o.treesPerTile]);
            this.initializedTiles += tileCount;
        }
        camera.updateWorldMatrix(true, false);
        this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const eye = [camera.matrixWorld.elements[12]!, camera.matrixWorld.elements[13]!, camera.matrixWorld.elements[14]!];
        this.cameraData.set(this.viewProj.elements);
        this.cameraData.set(eye, 16);
        this.camera.write(this.cameraData);
        const tileSize = o.size / o.tilesPerSide;
        const reach = o.farDistance + tileSize*Math.SQRT1_2;
        let count = 0;
        for (let i = 0; i < this.initializedTiles; i++) {
            const x = (i % o.tilesPerSide + .5)*tileSize - o.size/2 - eye[0]!;
            const z = (Math.floor(i/o.tilesPerSide) + .5)*tileSize - o.size/2 - eye[2]!;
            if (x*x + z*z <= reach*reach) this.tileList[count++] = i;
        }
        this.reset.dispatchThreads({ counters: this.counters.uav }, [1]);
        if (count > 0) {
            this.tiles.write(this.tileList.subarray(0, count));
            this.cull.dispatchThreads({ trees: this.placement, tiles: this.tiles, visibleWrite: this.visible.uav,
                counters: this.counters.uav, camera: this.camera, nearRange: o.nearDistance,
                farRange: o.farDistance, tileCount: count, perTile: o.treesPerTile, capacity: o.visibleCapacity }, [o.treesPerTile, count]);
        }
        this.argsPipeline.dispatchThreads({ args: this.args.uav, counters: this.counters.uav, capacity: o.visibleCapacity }, [1]);
        for (const lod of [0, 1]) {
            const clear = lod === 0 ? { clearColor: [.32,.43,.52,1] as const, clearDepth: 0 } : {};
            this.raster.draw({ trees: this.placement, visible: this.visible, camera: this.camera,
                timeSec, lod, capacity: o.visibleCapacity }, { ...clear, targets: [color], depth,
                indirect: { buffer: this.args, offset: lod*16, count: 1 } });
        }
    }

    /** Reads real GPU counters after command completion. */
    async stats(): Promise<GPUForestStats> {
        const values = new Uint32Array(await this.counters.read());
        return { near: values[0]!, far: values[1]!, generated: values[2]! };
    }

    /** Releases all forest-owned GPU resources. */
    dispose(): void {
        for (const resource of [this.placement, this.visible, this.args, this.counters, this.camera, this.tiles, this.generate, this.reset,
            this.cull, this.argsPipeline, this.raster]) resource.dispose();
    }
}
