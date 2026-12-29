import { applyRenderSettings, pageBackend } from "./settings";
// Virtualized geometry runtime: residency of the streamed cluster pages, the GPU traversal of the
// cluster DAGs, the mesh shader raster pass that writes the renderer's visibility buffer, and the table the material resolve reads.
import { NovaError } from "../errors";
import { BufferUsage, ComputePipeline, GraphicsPipeline, GpuBuffer, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createGraphicsPipeline, createTexture, videoMemory } from "../gpu";
import { Matrix4 } from "../math";
import type { Material } from "../scene/material";
import { InstanceOrder } from "../scene/instance-order";
import type { Mesh } from "../scene/mesh";
import { VirtualGeometry, VirtualMesh } from "../scene/virtualmesh";
import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
import { INSTANCE_FLOATS, type GpuGeometry, packInstance } from "./gpuscene";

const NO_PAGE = 0xffffffff;
const PAGE_BYTES = 131072;
const QUEUE_CAPACITY = 1 << 21;
const VISIBLE_CAPACITY = 1 << 21;
const FLAG_VIRTUAL = 64;
const HZB_MAX_LEVELS = 12;

function vertexCutout(m: VirtualMesh): boolean { return m.material.vertexAlpha && m.material.alphaTest > 0; }

// Tail of the GPU page table, shared with vg_cull.slang. Only mixed use requires two instance paths.
const COARSE = 0, PROTECTED = 1, WAITING = 2, MIXED = 3;
const CULL_DATA_BYTES = 224;   // 6 planes + the view-projection of the previous and of this frame

/**
 * Settings and statistics of the virtualized geometry (`renderer.virtualGeometry`). nova.json: `"render": { "virtualGeometry": { "poolMB": 2048 } }` sets any setting.
 *
 * @example
 * renderer.virtualGeometry.settings.errorPixels = 2;   // coarser clusters, faster
 * renderer.virtualGeometry.settings.poolMB = 1024;
 */
export class VirtualGeometrySettings {
    /** A cluster is drawn when its simplification error projects to at most this many pixels. */
    errorPixels = 1;
    /** Size of the GPU page pool in MB (never more than the container has or 4 GB). 0 = automatic: what is left of the video memory budget (`renderer.vramBudget`) after everything else and 1 GB of reserve. */
    poolMB = 0;
    /** Page loads started per frame. */
    maxLoadsPerFrame = 32;
    /** Page loads in flight at once. */
    maxPending = 64;
    /** Maximum page completions processed per nonblocking frame. */
    maxUploadsPerFrame = 96;
    /** Frames a page must be unused before it can be evicted. */
    evictAfterFrames = 8;
    /** Wait for requested pages. Vertex cutouts use the baked coverage pages when the pool fits them.
     * Otherwise normal screen-space feedback applies. Check {@link VirtualGeometrySystem.stats}. */
    blocking = false;
    private requestedBackend: "auto" | "directstorage" | "cpu" = "auto";
    /** Select before streaming begins. Auto prefers DirectStorage when available. See stats.backend for the actual loader. */
    get backend(): "auto" | "directstorage" | "cpu" { return this.requestedBackend; }
    set backend(value: "auto" | "directstorage" | "cpu") { this.requestedBackend = pageBackend("virtualGeometry", value); }
    /** Turns the whole system off (virtual meshes are not drawn). */
    enabled = true;
    /** Hierarchical occlusion culling of clusters (two passes against a depth pyramid). */
    occlusionCulling = true;
}

/** CPU residency of the current submission. GPU traversal and draw counters arrive about two frames later. */
export interface VirtualGeometryStats {
    instances: number;
    /** Clusters drawn. */
    clusters: number;
    /** Triangles drawn. */
    triangles: number;
    /** Clusters the traversal looked at. */
    visited: number;
    frustumCulled: number;
    /** Cluster groups found hidden behind other geometry (second pass). */
    occluded: number;
    /** Clusters that wanted a finer level (or their own page) that is not resident. */
    blocked: number;
    overflow: boolean;
    /** Distinct submitted meshes using a complete protected cut. Counts residency, not visible pixels. */
    coverageReady: number;
    /** Requested protected cuts still loading. */
    coveragePending: number;
    /** Requested protected cuts that could not fit alongside required pages and use ordinary feedback. */
    coverageOverBudget: number;
    residentPages: number;
    poolPages: number;
    poolBytes: number;
    pendingLoads: number;
    /** Actual loader, empty until the pool is bound. */
    backend: string;
    pagesLoaded: number;
    pagesEvicted: number;
    /** Failed page reads since initialization. Failed slots are released and never published. */
    pagesFailed: number;
    /** Frames since a page was last requested; 0 while the picture is still refining. */
    stableFrames: number;
}

interface Residency {
    geometry: VirtualGeometry;
    pageSlot: Int32Array;
    state: Uint8Array;        // 0 not resident, 1 loading, 2 resident
    pinned: Set<number>;
    pending: number;
    lastUsed: Int32Array;
    slotPage: Int32Array;
    freeSlots: number[];
    table: Uint32Array;       // CPU copy of the page table
    tableDirtyMin: number;
    tableDirtyMax: number;
}

/**
 * Runtime of virtualized geometry: streams cluster pages into a GPU pool, culls and selects clusters on the GPU and rasterizes them into the visibility buffer; tune it through `settings`, read `stats`.
 *
 * @example
 * const vg = renderer.virtualGeometry;
 * vg.settings.blocking = true;
 * console.log(vg.stats.clusters, vg.stats.residentPages);
 */
export class VirtualGeometrySystem {
    readonly settings = new VirtualGeometrySettings();
    readonly stats: VirtualGeometryStats = {
        instances: 0, clusters: 0, triangles: 0, visited: 0, frustumCulled: 0, occluded: 0, blocked: 0, overflow: false, coverageReady: 0, coveragePending: 0, coverageOverBudget: 0, residentPages: 0, poolPages: 0, poolBytes: 0,
        pendingLoads: 0, backend: "", pagesLoaded: 0, pagesEvicted: 0, pagesFailed: 0, stableFrames: 0,
    };

    /** Video memory budget in MB (set by the renderer); the automatic pool size is derived from it. */
    budgetMB = 8192;
    private geometry: VirtualGeometry | null = null;
    private res: Residency | null = null;
    private pipelines: Record<"beginFrame" | "seed" | "prepare" | "traverse" | "finish", ComputePipeline> | null = null;
    private raster: GraphicsPipeline | null = null;
    private cutoutRaster: GraphicsPipeline | null = null;
    private cutout = false;
    private clusters: GpuBuffer | null = null;
    private children: GpuBuffer | null = null;
    private pageTable: GpuBuffer | null = null;
    private pool: GpuBuffer | null = null;
    private instances: GpuBuffer | null = null;
    private queues: GpuBuffer | null = null;
    private hzbLevels: GpuTexture[] = [];
    private hzbTable: GpuBuffer | null = null;
    private hzbKey = "";
    private hzbValid = false;
    private hzbPipeline: ComputePipeline | null = null;
    private touchPipeline: ComputePipeline | null = null;
    private counters: GpuBuffer | null = null;
    private args: GpuBuffer | null = null;
    private visible: GpuBuffer | null = null;
    private feedback: GpuBuffer | null = null;
    private planes: GpuBuffer | null = null;
    private table: GpuBuffer | null = null;
    private store = new Float32Array(INSTANCE_FLOATS * 64);
    private storeU = new Uint32Array(this.store.buffer);
    private signature = "";
    /** World matrices (16 floats per instance) each mesh had when it was last packed: next pack's "previous frame" for the motion vectors. */
    private lastWorlds = new Map<number, { world: Float32Array; order?: InstanceOrder; meshIndex: number }>();
    /** @internal Draw ranges are replaced on repack so an asynchronous pixel query retains its submitted mapping. */
    instanceRanges: { start: number; count: number; objectId: number; meshIndex: number; materialId: number; vertexCutout: boolean }[] = [];
    /** The last pack had instances whose previous matrix differs from the current one. */
    private moving = false;
    private instanceCount = 0;
    private maxLevels = 0;
    private frameClock = 0;
    private feedbackData: Float32Array | null = null;
    private feedbackUints: Uint32Array | null = null;
    private feedbackPending = false;
    private countersPending = false;
    private lastRequestClock = 0;
    private readonly fakeMesh = { material: null as unknown as Material, receiveShadow: false, receiveLocalShadow: true };
    private readonly fakeGeo = { vertices: { srvIndex: 0 }, indices: { srvIndex: 0 }, indexCount: 0 };
    private readonly scratchWorld = new Matrix4();
    private readonly scratchLocal = new Matrix4();
    private readonly sphere = { x: 0, y: 0, z: 0, r: 0 };

    constructor() {
        applyRenderSettings("virtualGeometry", this.settings);
    }

    /** True while virtual meshes are being drawn. */
    get active(): boolean { return this.instanceCount > 0 && this.settings.enabled; }

    /** Shader resource index of the table the resolve pass reads, 0xffffffff when nothing virtual is drawn. */
    get tableIndex(): number { return this.active && this.table ? this.table.srvIndex : 0xffffffff; }

    private ensure(geometry: VirtualGeometry): void {
        if (this.geometry === geometry) return;
        if (this.geometry) throw new NovaError("NV-RENDER-0003", "a scene can use virtual meshes of one VirtualGeometry only (this renderer already draws another container)");
        if (geometry.pending) throw new NovaError("NV-RENDER-0003", "another page pool has pending loads for this container");
        this.geometry = geometry;
        const stats = this.stats;
        this.pipelines = {
            beginFrame: createComputePipeline({ file: "nova/vg_cull.slang", entry: "beginFrame", name: "nova vg begin" }),
            seed: createComputePipeline({ file: "nova/vg_cull.slang", entry: "seed", name: "nova vg seed" }),
            prepare: createComputePipeline({ file: "nova/vg_cull.slang", entry: "prepare", name: "nova vg prepare" }),
            traverse: createComputePipeline({ file: "nova/vg_cull.slang", entry: "traverse", name: "nova vg traverse" }),
            finish: createComputePipeline({ file: "nova/vg_cull.slang", entry: "finish", name: "nova vg finish" }),
        };
        const upload = (name: string, data: ArrayBuffer, stride: number): GpuBuffer => {
            const b = createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / stride) * stride), stride, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
            if (data.byteLength > 0) b.write(data);
            return b;
        };
        this.clusters = upload("nova vg clusters", geometry.table("clusters"), 64);
        this.children = upload("nova vg children", geometry.table("children"), 4);
        const pages = geometry.pageCount;
        let poolMB = this.settings.poolMB;
        if (poolMB <= 0) {
            const used = videoMemory().usageMB;
            poolMB = Math.max(256, this.budgetMB - used - 1024);
        }
        const poolPages = Math.max(1, Math.min(pages, Math.floor(poolMB * 1048576 / PAGE_BYTES), 32767));
        this.pool = createBuffer({ size: poolPages * PAGE_BYTES, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.Streaming, name: "nova vg pool" });
        stats.backend = geometry.setBackend(this.settings.backend, this.pool);
        const tableWords = Math.max(4, pages + geometry.meshCount);
        this.pageTable = createBuffer({ size: tableWords * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova vg page table" });
        const table = new Uint32Array(tableWords).fill(NO_PAGE);
        this.pageTable.write(table);
        this.queues = createBuffer({ size: 3 * QUEUE_CAPACITY * 8, stride: 8, usage: BufferUsage.Storage, name: "nova vg queues" });
        this.counters = createBuffer({ size: 64, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc, name: "nova vg counters" });
        this.args = createBuffer({ size: 48, stride: 4, usage: BufferUsage.Storage | BufferUsage.Indirect, name: "nova vg args" });
        this.visible = createBuffer({ size: VISIBLE_CAPACITY * 8, stride: 8, usage: BufferUsage.Storage, name: "nova vg visible" });
        this.feedback = createBuffer({ size: Math.max(16, pages * 8), stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc | BufferUsage.CopyDst, name: "nova vg feedback" });
        this.feedback.write(new Uint32Array(Math.max(4, pages * 2)));
        this.planes = createBuffer({ size: CULL_DATA_BYTES, stride: CULL_DATA_BYTES, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova vg planes" });
        this.table = createBuffer({ size: 32, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova vg table" });
        this.res = {
            geometry, pageSlot: new Int32Array(pages).fill(-1), state: new Uint8Array(pages), pinned: new Set(), pending: 0, lastUsed: new Int32Array(pages),
            slotPage: new Int32Array(poolPages).fill(-1), freeSlots: Array.from({ length: poolPages }, (_, i) => poolPages - 1 - i), table,
            tableDirtyMin: pages, tableDirtyMax: -1,
        };
        stats.poolPages = poolPages;
        stats.poolBytes = poolPages * PAGE_BYTES;
        const poolBytes = poolPages * PAGE_BYTES;
        if (poolBytes < pages * PAGE_BYTES) console.log(`virtual geometry: ${(pages * PAGE_BYTES / 1048576).toFixed(0)} MB of pages stream through a ${(poolBytes / 1048576).toFixed(0)} MB pool`);
    }

    /**
     * Frees about `bytes` of video memory by reallocating the page pool smaller (never below what the pinned pages and the pages in use need,
     * and never below 128 MB). Residency restarts: the pinned pages come back first and the picture shows coarse levels for a few frames
     * while the finer ones stream in again. Returns the bytes freed (0 when the pool is already as small as it can be).
     */
    shrinkPool(bytes: number): number {
        const res = this.res;
        if (!res || !this.pool || !this.geometry) return 0;
        const old = res.slotPage.length;
        const floor = Math.max(1024, res.pinned.size + Math.ceil(this.stats.residentPages * 0.6));
        const target = Math.max(floor, old - Math.ceil(bytes / PAGE_BYTES));
        if (target >= old) return 0;
        // Loads still in flight write into the old pool: let them land first.
        this.finishLoads(true);
        this.pool.dispose();
        this.pool = createBuffer({ size: target * PAGE_BYTES, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.Streaming, name: "nova vg pool" });
        this.stats.backend = this.geometry.setBackend(this.settings.backend, this.pool);
        res.pageSlot.fill(-1);
        res.state.fill(0);
        res.lastUsed.fill(0);
        res.slotPage = new Int32Array(target).fill(-1);
        res.freeSlots = Array.from({ length: target }, (_, i) => target - 1 - i);
        res.table.fill(NO_PAGE);
        res.tableDirtyMin = 0;
        res.tableDirtyMax = res.table.length - 1;
        res.pinned.clear();
        this.feedbackData = null;
        this.feedbackUints = null;
        this.stats.poolPages = target;
        this.stats.poolBytes = target * PAGE_BYTES;
        this.stats.residentPages = 0;
        console.log(`virtual geometry: the page pool shrank from ${(old * PAGE_BYTES / 1048576).toFixed(0)} MB to ${(target * PAGE_BYTES / 1048576).toFixed(0)} MB (video memory budget)`);
        return (old - target) * PAGE_BYTES;
    }

    /**
     * Packs the instances of the visible virtual meshes, advances the residency (reads the feedback of an earlier frame, starts and completes page loads)
     * and publishes the table for the resolve pass. `materialSlot` maps a material to its record in the renderer's material buffer.
     */
    update(meshes: readonly VirtualMesh[], materialSlot: (material: Material) => number, planes: Float32Array, frameIndex: number, viewProj: ArrayLike<number>, prevViewProj: ArrayLike<number>): void {
        this.frameClock = frameIndex + 1;
        this.stats.coverageReady = this.stats.coveragePending = this.stats.coverageOverBudget = 0;
        if (!this.settings.enabled || meshes.length === 0) {
            // A later draw may have exactly the same signature, but no consecutive visibility history.
            // Invalidate the packed list and occlusion, not the raster pool or its pending page loads.
            if (this.instanceCount) {
                this.signature = "";
                this.lastWorlds.clear();
                this.instanceRanges = [];
                this.resetOcclusion();
            }
            this.instanceCount = 0;
            this.stats.instances = 0;
            return;
        }
        this.ensure(meshes[0]!.geometry);
        for (const m of meshes) if (m.geometry !== this.geometry) throw new NovaError("NV-RENDER-0003", "a scene can use virtual meshes of one VirtualGeometry only");
        this.cullData.set(planes.subarray(0, 24), 0);
        this.cullData.set(prevViewProj, 24);
        this.cullData.set(viewProj, 40);
        this.planes!.write(this.cullData);
        this.packInstances(meshes, materialSlot);
        const pending = this.res!.pending;
        const cuts = this.pinMeshes(meshes);
        this.stream(pending);
        this.publishCuts(cuts);
        const res = this.res!;
        if (res.tableDirtyMax >= res.tableDirtyMin) {
            this.pageTable!.write(res.table.subarray(res.tableDirtyMin, res.tableDirtyMax + 1), res.tableDirtyMin * 4);
            res.tableDirtyMin = res.table.length;
            res.tableDirtyMax = -1;
        }
        this.table!.write(new Uint32Array([this.clusters!.srvIndex, this.pageTable!.srvIndex, this.pool!.srvIndex, this.visible!.srvIndex, this.instances!.srvIndex, 0, 0, 0]));
    }

    private packInstances(meshes: readonly VirtualMesh[], materialSlot: (material: Material) => number): void {
        let total = 0;
        let hash = 2166136261;
        let levels = 0;
        this.cutout = false;
        const mix = (v: number): void => { hash = Math.imul(hash ^ v, 16777619); };
        for (const m of meshes) {
            total += m.count;
            if (m.material.alphaTest > 0) this.cutout = true;
            mix(Number(vertexCutout(m))); mix(m.id); mix(m.worldVersion); mix(m.instanceVersion); mix(m.count); mix(m.meshIndex); mix(m.material.id); mix(materialSlot(m.material)); mix(m.material.version); mix((m.receiveShadow ? 1 : 0) | (m.receiveLocalShadow ? 2 : 0));
            levels = Math.max(levels, m.geometry.meshes[m.meshIndex]!.levels);
        }
        const signature = `${hash}:${total}:${meshes.length}`;
        this.maxLevels = levels + 1;
        this.stats.instances = total;
        // Unchanged since the last pack: nothing to do, unless the last pack moved instances (its previous matrices differ from the current ones, so
        // the motion vectors would keep reporting that motion): pack once more with previous = current.
        if (signature === this.signature && this.instances && !this.moving) return;
        this.signature = signature;
        this.moving = false;
        const need = Math.max(1, total) * INSTANCE_FLOATS;
        if (this.store.length < need) {
            this.store = new Float32Array(Math.ceil(need * 1.25));
            this.storeU = new Uint32Array(this.store.buffer);
        }
        const store = this.store, storeU = this.storeU, sphere = this.sphere, local = this.scratchLocal, world = this.scratchWorld;
        let n = 0;
        this.instanceRanges = [];
        for (const m of meshes) {
            const info = m.geometry.meshes[m.meshIndex]!;
            const cx = info.center[0], cy = info.center[1], cz = info.center[2];
            this.fakeMesh.material = m.material;
            this.fakeMesh.receiveShadow = m.receiveShadow;
            this.fakeMesh.receiveLocalShadow = m.receiveLocalShadow;
            const materialIndex = materialSlot(m.material);
            this.instanceRanges.push({ start: n, count: m.count, objectId: m.id, meshIndex: m.meshIndex, materialId: m.material.id, vertexCutout: vertexCutout(m) });
            const old = this.lastWorlds.get(m.id), order = m.instanceOrder;
            const previous = old?.meshIndex === m.meshIndex ? old : undefined;
            const current = previous && previous.order === order && previous.world.length === m.count*16 ? previous.world : new Float32Array(m.count*16);
            this.lastWorlds.set(m.id,{ world: current, order, meshIndex: m.meshIndex });
            const prev = new Float32Array(16);
            for (let i = 0; i < m.count; i++, n++) {
                local.fromArray(m.instanceMatrix, i * 16);
                world.multiplyMatrices(m.matrixWorld, local);
                const e = world.elements;
                const prior = previous ? InstanceOrder.previous(previous.order,previous.world.length/16,order,i) : -1;
                for (let k = 0; k < 16; k++) {
                    const value = Math.fround(e[k]);
                    prev[k] = prior < 0 ? value : previous!.world[prior*16+k];
                    current[i*16+k] = value;
                    if (prev[k] !== value) this.moving = true;
                }
                sphere.x = e[0]! * cx + e[4]! * cy + e[8]! * cz + e[12]!;
                sphere.y = e[1]! * cx + e[5]! * cy + e[9]! * cz + e[13]!;
                sphere.z = e[2]! * cx + e[6]! * cy + e[10]! * cz + e[14]!;
                const scale = Math.sqrt(Math.max(e[0]! * e[0]! + e[1]! * e[1]! + e[2]! * e[2]!, e[4]! * e[4]! + e[5]! * e[5]! + e[6]! * e[6]!, e[8]! * e[8]! + e[9]! * e[9]! + e[10]! * e[10]!));
                sphere.r = info.radius * scale;
                packInstance(this.fakeMesh as unknown as Mesh, world, prev, sphere, this.fakeGeo as unknown as GpuGeometry, materialIndex, FLAG_VIRTUAL, store, storeU, n, true, order?.keys[i] ?? i);
                const f = n * INSTANCE_FLOATS;
                storeU[f + 48] = m.meshIndex;
                storeU[f + 49] = info.rootCluster;
                storeU[f + 51] = Number(vertexCutout(m)); // virtual indexCount is unused by mesh draws
                store[f + 53] = scale;
            }
        }
        if (this.lastWorlds.size > meshes.length) {
            const alive = new Set(meshes.map((m) => m.id));
            for (const id of this.lastWorlds.keys()) if (!alive.has(id)) this.lastWorlds.delete(id);
        }
        this.instanceCount = n;
        const bytes = n * INSTANCE_FLOATS * 4;
        if (!this.instances || this.instances.size < bytes) {
            this.instances?.dispose();
            this.instances = createBuffer({ size: Math.max(4, Math.ceil(bytes * 1.25 / (INSTANCE_FLOATS * 4))) * INSTANCE_FLOATS * 4, stride: INSTANCE_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova vg instances" });
        }
        this.instances.write(store.subarray(0, n * INSTANCE_FLOATS));
    }

    private readonly cullData = new Float32Array(CULL_DATA_BYTES / 4);
    /** Keep the coarse pages of the current meshes, not every mesh ever seen by this renderer. */
    private pinMeshes(meshes: readonly VirtualMesh[]): Map<number, number> {
        const res = this.res!, pinned = res.pinned, cuts = new Map<number, number>();
        const opaque = new Set<number>(), requests = new Set<number>();
        pinned.clear();
        for (const m of meshes) {
            if (!m.count) continue;
            const info = m.geometry.meshes[m.meshIndex]!;
            if (vertexCutout(m)) requests.add(m.meshIndex);
            else opaque.add(m.meshIndex);
            if (pinned.has(info.pageStart)) continue;
            const count = Math.min(info.pageCount, Math.max(1, info.pinnedPages));
            for (let p = info.pageStart; p < info.pageStart + count; p++) pinned.add(p);
            if (info.coveragePages) cuts.set(m.meshIndex, COARSE);
        }
        const infoOf = (index: number) => this.geometry!.meshes[index]!;
        // Exchange cheaper cuts first. A mixed mesh must retain its ordinary LOD roots as well.
        const cost = (index: number): number => {
            const info = infoOf(index), coarse = Math.max(1, info.pinnedPages);
            const overlap = Math.min(info.coveragePages, Math.max(0, coarse - info.coverageOffset));
            return info.coveragePages - (opaque.has(index) ? overlap : coarse);
        };
        const coverage: number[] = [];
        for (const index of [...requests].filter(i => cuts.has(i)).sort((a,b) => cost(a)-cost(b))) {
            const info = infoOf(index), extra = cost(index);
            if (extra > 0 && pinned.size + extra > res.slotPage.length) {
                this.stats.coverageOverBudget++;
                continue;
            }
            const mixed = opaque.has(index);
            if (!mixed) {
                for (let i = 0; i < Math.max(1, info.pinnedPages); i++) pinned.delete(info.pageStart + i);
            }
            cuts.set(index, mixed ? MIXED : PROTECTED);
            const first = info.pageStart + info.coverageOffset;
            for (let p = first; p < first + info.coveragePages; p++) {
                if (!pinned.has(p) && res.state[p] === 0) coverage.push(p);
                pinned.add(p);
            }
        }
        if (pinned.size > res.slotPage.length) {
            throw new NovaError("NV-RENDER-0003", `virtual geometry requires ${pinned.size} minimum pages, pool holds ${res.slotPage.length}. Increase poolMB before rendering.`);
        }
        // A material edit alone does not invalidate geometry. Reuse an already complete cut
        // after disabling vertex alpha, without initiating new loads or displacing another cut.
        for (const index of opaque) {
            if (requests.has(index) || !cuts.has(index)) continue;
            const info = infoOf(index), first = info.pageStart + info.coverageOffset;
            if (pinned.size + info.coveragePages - Math.max(1, info.pinnedPages) > res.slotPage.length) continue;
            let p = first;
            while (p < first + info.coveragePages && res.state[p] === 2) p++;
            if (p < first + info.coveragePages) continue;
            for (let i = 0; i < Math.max(1, info.pinnedPages); i++) pinned.delete(info.pageStart + i);
            for (p = first; p < first + info.coveragePages; p++) pinned.add(p);
            cuts.set(index, PROTECTED);
        }
        // When there is no protected boundary in the metadata, only a fully resident mesh
        // guarantees a blocking cold start without waiting for the first GPU request.
        if (this.settings.blocking) for (const index of requests) {
            const info = infoOf(index);
            if (info.coveragePages || pinned.size + info.pageCount - Math.max(1, info.pinnedPages) > res.slotPage.length) continue;
            for (let i = 0; i < info.pageCount; i++) pinned.add(info.pageStart + i);
        }
        const pages: number[] = [];
        for (const p of pinned) if (res.state[p] === 0) pages.push(p);
        if (pages.length === 0) return cuts;
        if (!this.settings.blocking && coverage.length) {
            const limit = Math.min(this.settings.maxPending - res.pending, this.settings.maxLoadsPerFrame);
            // New coverage pages were appended after mandatory roots. Preserve their order and
            // keep a coarse preview during a multi-frame transfer whenever a slot is available.
            if (pages.length > limit) {
                pages.length -= coverage.length;
                for (const [index, mode] of cuts) {
                    const info = infoOf(index);
                    if (mode !== PROTECTED || !info.coverageOffset || pinned.size >= res.slotPage.length) continue;
                    pinned.add(info.pageStart);
                    if (res.state[info.pageStart] === 0 && pages.length < limit) pages.push(info.pageStart);
                }
                for (const page of coverage) {
                    if (pages.length >= limit) break;
                    pages.push(page);
                }
            }
        }
        const candidates: number[] = [];
        if (pages.length > res.freeSlots.length) {
            if (this.settings.blocking && res.pending) this.finishLoads(true);
            for (const p of res.slotPage) if (p >= 0 && res.state[p] === 2 && !pinned.has(p)) candidates.push(p);
            candidates.sort((a, b) => res.lastUsed[a]! - res.lastUsed[b]! || b - a);
        }
        // Nonblocking frames may still have in-flight slots. Retry missing pages on the next update.
        // A direct storage write could race the previous draw. Use a frame-ordered upload for immediate replacement.
        this.startLoads(pages, candidates, candidates.length > 0);
        return cuts;
    }

    private publishCuts(cuts: Map<number, number>): void {
        const res = this.res!;
        for (const [index, requested] of cuts) {
            const info = this.geometry!.meshes[index]!;
            let mode = requested;
            if (requested !== COARSE) {
                const first = info.pageStart + info.coverageOffset;
                for (let p = first; p < first + info.coveragePages; p++) {
                    if (res.state[p] === 2) continue;
                    mode = requested === PROTECTED && res.state[info.pageStart] !== 2 ? WAITING : COARSE;
                    break;
                }
                if (mode === requested) this.stats.coverageReady++;
                else this.stats.coveragePending++;
            }
            const word = res.state.length + index;
            if (res.table[word] !== mode) {
                res.table[word] = mode;
                this.markTable(word);
            }
        }
    }

    /** @internal Read the submitted page table without GPU readback. The same mesh can have mixed material roles. */
    residencySnapshot(offset: number, limit: number) {
        const res = this.res!, geometry = this.geometry!;
        const { poolPages, residentPages, pendingLoads, coverageReady, coveragePending, coverageOverBudget } = this.stats;
        return { total: this.instanceRanges.length, poolPages, residentPages, pendingLoads, coverageReady, coveragePending, coverageOverBudget,
            meshes: this.instanceRanges.slice(offset,offset+limit).map(row => {
                const info = geometry.meshes[row.meshIndex]!;
                const mode = res.table[res.state.length + row.meshIndex];
                const coverage = mode === PROTECTED || (mode === MIXED && row.vertexCutout) ? "protected"
                    : mode === WAITING ? "waiting" : "feedback";
                return { ...row, coverage, coveragePages: info.coveragePages, pageCount: info.pageCount };
            }) };
    }

    private takeSlot(candidates: number[], cursor: { i: number }): number {
        const res = this.res!;
        const free = res.freeSlots.pop();
        if (free !== undefined) return free;
        while (cursor.i < candidates.length) {
            const page = candidates[cursor.i++]!;
            if (res.state[page] !== 2) continue;
            const slot = res.pageSlot[page]!;
            res.pageSlot[page] = -1;
            res.state[page] = 0;
            res.table[page] = NO_PAGE;
            this.markTable(page);
            this.stats.pagesEvicted++;
            return slot;
        }
        return -1;
    }

    private markTable(page: number): void {
        const res = this.res!;
        if (page < res.tableDirtyMin) res.tableDirtyMin = page;
        if (page > res.tableDirtyMax) res.tableDirtyMax = page;
    }

    private startLoads(pages: number[], candidates: number[] = [], ordered = false): void {
        const cursor = { i: 0 };
        const res = this.res!;
        const loadPages: number[] = [], slots: number[] = [];
        for (const page of pages) {
            const slot = this.takeSlot(candidates, cursor);
            if (slot < 0) break;
            res.state[page] = 1;
            res.pageSlot[page] = slot;
            res.slotPage[slot] = page;
            res.lastUsed[page] = this.frameClock;
            loadPages.push(page);
            slots.push(slot);
        }
        if (loadPages.length > 0) {
            try { this.geometry!.loadPages(this.pool!, loadPages, slots, ordered); }
            catch (error) {
                for (const page of loadPages) this.releaseLoad(page);
                throw error;
            }
            res.pending += loadPages.length;
        }
    }

    private releaseLoad(page: number): void {
        const res = this.res!, slot = res.pageSlot[page]!;
        res.state[page] = 0;
        res.pageSlot[page] = res.slotPage[slot] = -1;
        res.freeSlots.push(slot);
    }

    /** Residency step of a frame: take the feedback of an earlier frame, start loads for the pages it asked for, finish the loads that are done. */
    private stream(pendingAtStart: number): void {
        const res = this.res!, settings = this.settings;
        if (this.feedbackUints && this.feedbackData) {
            const u = this.feedbackUints, f = this.feedbackData;
            const pages = res.state.length;
            const wanted: number[] = [];
            for (let p = 0; p < pages; p++) {
                const used = u[p * 2]!;
                if (used > res.lastUsed[p]!) res.lastUsed[p] = used;
                if (f[p * 2 + 1]! > 0 && res.state[p] === 0) wanted.push(p);
            }
            if (wanted.length > 0) {
                this.lastRequestClock = this.frameClock;
                wanted.sort((a, b) => f[b * 2 + 1]! - f[a * 2 + 1]!);
                const budget = Math.min(settings.maxLoadsPerFrame - Math.max(0, res.pending - pendingAtStart), settings.maxPending - res.pending, wanted.length);
                if (budget > 0) {
                    // Pages unused for a while are the victims, the oldest (and, among equals, the finest level = highest page) first.
                    const candidates: number[] = [];
                    if (res.freeSlots.length < budget) {
                        for (let p = 0; p < pages; p++) {
                            if (res.state[p] === 2 && !res.pinned.has(p) && this.frameClock - res.lastUsed[p]! > settings.evictAfterFrames) candidates.push(p);
                        }
                        candidates.sort((a, b) => res.lastUsed[a]! - res.lastUsed[b]! || b - a);
                    }
                    this.startLoads(wanted.slice(0, budget), candidates);
                }
            }
            this.feedbackUints = null;
            this.feedbackData = null;
        }
        this.finishLoads(settings.blocking);
    }

    private finishLoads(blocking: boolean): void {
        const res = this.res!, geometry = this.geometry!, stats = this.stats;
        let failure: NovaError | undefined;
        while (res.pending) {
            if (!geometry.pending) throw new NovaError("NV-RENDER-0003", "virtual geometry closed or page completions consumed by another reader");
            for (const done of geometry.pollResults(blocking ? 1 << 20 : this.settings.maxUploadsPerFrame)) {
                res.pending--;
                const page = done.page!, slot = done.slot!;
                if (done.errorCode) {
                    this.releaseLoad(page);
                    stats.pagesFailed++;
                    failure ??= new NovaError(done.errorCode, done.message!);
                    continue;
                }
                res.state[page] = 2;
                res.table[page] = slot;
                res.lastUsed[page] = this.frameClock;
                this.markTable(page);
                stats.pagesLoaded++;
            }
            if (!blocking) break;
        }
        let resident = 0;
        for (let i = 0; i < res.slotPage.length; i++) if (res.slotPage[i]! >= 0 && res.state[res.slotPage[i]!] === 2 && res.pageSlot[res.slotPage[i]!] === i) resident++;
        stats.residentPages = resident;
        stats.pendingLoads = res.pending;
        if (failure || res.pending) this.lastRequestClock = this.frameClock;
        stats.stableFrames = this.frameClock - this.lastRequestClock;
        if (failure) throw failure;
    }

    /** (Re)creates the depth pyramid for a render size and rebuilds it from `depth` (reverse z, Sampled). */
    private buildPyramid(depth: GpuTexture): void {
        const key = `${depth.width}x${depth.height}`;
        if (key !== this.hzbKey) {
            for (const l of this.hzbLevels) l.dispose();
            this.hzbLevels = [];
            const count = Math.min(HZB_MAX_LEVELS, Math.max(1, Math.floor(Math.log2(Math.max(depth.width, depth.height)))));
            for (let i = 0; i < count; i++) {
                this.hzbLevels.push(createTexture({
                    width: Math.max(1, (depth.width + (2 << i) - 1) >> (i + 1)), height: Math.max(1, (depth.height + (2 << i) - 1) >> (i + 1)), format: "r32float",
                    usage: TextureUsage.Storage | TextureUsage.Sampled, name: `nova vg hzb ${i}`,
                }));
            }
            this.hzbTable ??= createBuffer({ size: 64, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova vg hzb table" });
            const table = new Uint32Array(16);
            table[0] = count; table[1] = depth.width; table[2] = depth.height;
            this.hzbLevels.forEach((l, i) => { table[3 + i] = l.srvIndex; });
            this.hzbTable.write(table);
            this.hzbKey = key;
            this.hzbValid = false;
        }
        this.hzbPipeline ??= createComputePipeline({ file: "nova/vg_hzb.slang", entry: "main", name: "nova vg hzb" });
        this.touchPipeline ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        let src: GpuTexture = depth;
        for (const level of this.hzbLevels) {
            this.hzbPipeline.dispatchThreads({ source: src, output: level.uav, srcSize: [src.width, src.height], size: [level.width, level.height] }, [level.width, level.height]);
            src = level;
        }
        for (const level of this.hzbLevels) this.touchPipeline.dispatch({ buffer: level }, [1]);
    }

    /** Forget the depth pyramid (after a camera cut): the next frame traverses without the first occlusion test. */
    resetOcclusion(): void { this.hzbValid = false; }

    /**
     * Records the traversal and the raster passes; call between the cull and the resolve passes. Draws into `visibility`/`depth` without clearing
     * them. Two passes: the first against the depth pyramid of the last frame, the second (after the pyramid was rebuilt from what the first drew)
     * for the nodes the first found hidden.
     */
    run(frameBuffer: GpuBuffer, visibility: GpuTexture, depth: GpuTexture, materials?: GpuBuffer): void {
        if (!this.active) return;
        if (this.cutout && !materials) throw new NovaError("NV-RENDER-0003", "virtual cutouts require the scene material buffer");
        const variant = this.cutout ? "cutoutRaster" : "raster";
        const raster = this[variant] ??= createGraphicsPipeline({
            file: "nova/vg_raster.slang", meshEntry: "meshMain", pixelEntry: "psMain", colorFormats: ["rg32uint"], depthFormat: "depth32float",
            cull: "none", depthTest: true, depthWrite: true, depthCompare: "greater", name: this.cutout ? "nova vg cutout" : "nova vg raster",
            defines: this.cutout ? [...BUILTIN_MATERIAL_DEFINES] : [],
        });
        const pl = this.pipelines!;
        const occlusion = this.settings.occlusionCulling;
        const pages = this.res!.state.length;
        const base = {
            clusters: this.clusters, children: this.children, pageTable: this.pageTable, instances: this.instances, frame: frameBuffer, cull: this.planes,
            queues: this.queues!.uav, counters: this.counters!.uav, visible: this.visible!.uav, feedback: this.feedback!.uav, args: this.args!.uav,
            instanceCount: this.instanceCount, pageCount: pages, errorPixels: this.settings.errorPixels, queuePair: 0, pass: 0, hzb: 0xffffffff,
        };
        const levels = this.maxLevels;
        const traverse = (pass: number, firstSrc: number): void => {
            const hzb = occlusion && (pass === 1 || this.hzbValid) && this.hzbTable ? this.hzbTable.srvIndex : 0xffffffff;
            let src = firstSrc, dst = firstSrc === 0 ? 1 : 0;
            for (let level = 0; level < levels; level++) {
                const p = { ...base, queuePair: src | (dst << 8), pass, hzb };
                pl.prepare.dispatchThreads(p, [1]);
                pl.traverse.dispatchIndirect(p, this.args!, 0);
                src = dst;
                dst = src === 0 ? 1 : 0;
            }
            pl.finish.dispatchThreads({ ...base, pass, hzb }, [1]);
        };
        const draw = (pass: number, argsOffset: number): void => {
            raster.draw(
                { ...(this.cutout ? { materials } : {}), frame: frameBuffer, instances: this.instances, clusters: this.clusters, pool: this.pool, visible: this.visible, pageTable: this.pageTable, counters: this.counters, pass },
                { targets: [visibility], depth, indirect: { buffer: this.args!, count: 1, offset: argsOffset } },
            );
        };
        pl.beginFrame.dispatchThreads(base, [Math.max(64, pages)]);
        pl.seed.dispatchThreads(base, [this.instanceCount]);
        traverse(0, 0);
        draw(0, 16);
        if (occlusion) {
            this.buildPyramid(depth);
            // The second pass reads the deferred nodes (counter 8, queue section 2) first and ping-pongs between the two queues after that.
            traverse(1, 8);
            draw(1, 32);
            this.buildPyramid(depth);
            this.hzbValid = true;
        }
        this.readbacks();
    }

    private readbacks(): void {
        const stats = this.stats;
        if (!this.feedbackPending) {
            this.feedbackPending = true;
            void this.feedback!.read().then((raw) => {
                this.feedbackUints = new Uint32Array(raw);
                this.feedbackData = new Float32Array(raw);
                this.feedbackPending = false;
            });
        }
        if (!this.countersPending) {
            this.countersPending = true;
            void this.counters!.read().then((raw) => {
                const c = new Uint32Array(raw);
                stats.clusters = Math.min(c[2]!, VISIBLE_CAPACITY);
                stats.overflow = c[3] !== 0;
                stats.visited = c[4]!;
                stats.frustumCulled = c[5]!;
                stats.occluded = c[10]!;
                stats.blocked = c[6]!;
                stats.triangles = c[7]!;
                this.countersPending = false;
            });
        }
    }

    dispose(): void {
        // DirectStorage may still write this pool. Do not leave stale completions for a subsequent renderer.
        if (this.res?.pending && this.geometry) {
            while (this.geometry.pending > 0) {
                for (const result of this.geometry.pollResults(1 << 20)) {
                    if (result.errorCode) console.warn(`${result.errorCode}: ${result.message}`);
                }
            }
        }
        if (this.pipelines) for (const pipeline of Object.values(this.pipelines)) pipeline.dispose();
        this.pipelines = null;
        this.cutoutRaster?.dispose(); this.cutoutRaster = null;
        this.raster?.dispose(); this.hzbPipeline?.dispose(); this.touchPipeline?.dispose();
        this.raster = this.hzbPipeline = this.touchPipeline = null;
        for (const b of [this.clusters, this.children, this.pageTable, this.pool, this.instances, this.queues, this.hzbTable, this.counters, this.args, this.visible, this.feedback, this.planes, this.table]) b?.dispose();
        for (const l of this.hzbLevels) l.dispose();
        this.hzbLevels = [];
        this.clusters = this.children = this.pageTable = this.pool = this.instances = this.queues = this.hzbTable = null;
        this.counters = this.args = this.visible = this.feedback = this.planes = this.table = null;
        this.hzbKey = ""; this.hzbValid = false;
        this.res = null;
        this.geometry = null;
        this.instanceRanges = []; this.lastWorlds.clear();
    }
}
