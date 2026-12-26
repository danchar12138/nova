import { applyRenderSettings } from "./settings";
import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// Virtual texture runtime : a fixed pool of physical BC7 pages, a page table that maps every page of every virtual
// texture to a pool tile (or to its nearest resident coarser page), a feedback pass that tells which pages the screen needs, and the streaming that loads them.
import { renderConfig } from "../app";
import { NovaError } from "../errors";
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import type { VirtualTexture, VtHandle } from "../scene/virtualtexture";

const NO_PAGE = 0xffffffff;
const TILE = 144;
const TAIL_BYTES = 5488;
const FEEDBACK_CAPACITY = 8192;
const TABLE_RECORD = 64;
const TABLE_HEADER = 64;

/**
 * Settings of the virtual texture system (`renderer.virtualTextures.settings`). The sizes are read when the first virtual texture is used by a material
 * (set them before that, or in nova.json: `"render": { "virtualTextures": { "poolMB": 128 } }`); the others can change at any time.
 *
 * @example
 * renderer.virtualTextures.settings.poolMB = 128;       // before the first material with a virtual texture is drawn
 * renderer.virtualTextures.settings.maxLoadsPerFrame = 96;
 */
export class VirtualTextureSettings {
    /** Video memory of the page pools of baked virtual textures, MB: two thirds BC7 pages (144 x 144 texels incl. border, 20.25 KB each: colours, ORM) and one third BC5 pages (same size: normal maps); at most 379. The whole texture memory of every virtual texture. */
    poolMB = 192;
    /** Virtual textures that can be in use at once (each one costs a 5.4 KB tail; at most 2048). */
    maxTextures = 1024;
    /** Page table entries, in millions (4 bytes each, twice: the table and the feedback marks). A 4096 x 4096 texture has 1365 pages. */
    pageTableMillions = 2;
    /** Page loads started per frame. */
    maxLoadsPerFrame = 128;
    /** Page loads in flight at once. */
    maxPending = 512;
    /** Pages copied into the pool per frame. */
    maxUploadsPerFrame = 192;
    /** Frames a page must be unused before it can be replaced. */
    evictAfterFrames = 24;
    /** Anisotropic filtering of the pool sampler (1..8; the page border of 8 texels allows 8). */
    anisotropy = 8;
    /** Added to the mip level the shader picks (log2 units; positive = blurrier). 0.5 makes the sharpness match the hardware sampler on q-vt but lowers the FLIP only from 0.032 to 0.030 near and raises it far , so the default is 0. */
    lodBias = 0;
    /** Pixels between two feedback samples in each direction (1, 2, 4, 8). */
    feedbackStep = 4;
    /**
     * How pages reach the pool: "auto" (DirectStorage when it is available, else the CPU), "directstorage" or "cpu".
     * nova.json: `"render": { "vtBackend": "cpu" }`.
     */
    backend: "auto" | "directstorage" | "cpu" = (renderConfig.extra.vtBackend as "auto" | "directstorage" | "cpu" | undefined) ?? "auto";
    /** Turns the system off: materials with virtual textures draw without them. */
    enabled = true;
}

/** What the system did (about three frames late, see `feedback`). */
export interface VirtualTextureStats {
    /** Virtual textures registered. */
    textures: number;
    /** Pool tiles in all / in use. */
    poolPages: number;
    resident: number;
    /** Pages that were requested by the last feedback round, and how many of them were not resident. */
    requested: number;
    missing: number;
    /** Page loads in flight. */
    pending: number;
    /** Pages loaded and replaced since the start. */
    loaded: number;
    evicted: number;
    /** Share of the sampled pixels of the last feedback round that were shown from a coarser level than they wanted (0..1) and share with no page at all (the tail). */
    coarse: number;
    none: number;
    /** Video memory of the pool, page table and tail, MB. */
    memoryMB: number;
    /** "directstorage" or "cpu" (empty before the first load). */
    backend: string;
    /** The feedback list overflowed (more pages wanted than {@link FEEDBACK_CAPACITY}). */
    overflow: boolean;
}

interface Vt {
    tex: VirtualTexture;
    handle: VtHandle | null;
    id: number;
    width: number;
    height: number;
    flags: number;
    paged: number;
    base: number;
    total: number;
    levelStart: number[];
    pagesX: number[];
    pagesY: number[];
}

/**
 * The virtual texture runtime: one per process (`VirtualTextureSystem.shared`, also `renderer.virtualTextures`). Every renderer that draws materials with
 * {@link VirtualTexture}s feeds it the pages its pixels need and shares the pool.
 *
 * @example
 * const system = renderer.virtualTextures;
 * console.log(system.stats.resident, "of", system.stats.poolPages, "pages resident, coarse share", system.stats.coarse.toFixed(3));
 */
export class VirtualTextureSystem {
    private static instance: VirtualTextureSystem | null = null;
    private static normalsInstance: VirtualTextureSystem | null = null;
    private static generatedInstance: VirtualTextureSystem | null = null;
    private static configApplied = false;
    /** The process wide system of baked virtual textures (BC7 pages streamed from containers: colours, ORM and the like; created on first use). */
    static get shared(): VirtualTextureSystem {
        return (VirtualTextureSystem.instance ??= new VirtualTextureSystem("bc7"));
    }

    /** The system of baked normal maps (BC5 pages: same page table logic, own pool; it shares `settings` with {@link shared} and gets a third of `poolMB`). */
    static get normals(): VirtualTextureSystem {
        return (VirtualTextureSystem.normalsInstance ??= new VirtualTextureSystem("bc5"));
    }

    /** The system of runtime generated virtual textures (RGBA8 pages drawn by a {@link VirtualTextureGenerator}, the terrain colour): own pool, page table and feedback. */
    static get generated(): VirtualTextureSystem {
        return (VirtualTextureSystem.generatedInstance ??= new VirtualTextureSystem("generated"));
    }

    /** The systems that exist (the renderer feeds each of them). */
    static get all(): VirtualTextureSystem[] {
        return [VirtualTextureSystem.instance, VirtualTextureSystem.normalsInstance, VirtualTextureSystem.generatedInstance].filter((x): x is VirtualTextureSystem => x !== null);
    }

    /** The system that serves `texture`. */
    static of(texture: VirtualTexture): VirtualTextureSystem {
        return texture.generator ? VirtualTextureSystem.generated : texture.pageFormat === "bc5" ? VirtualTextureSystem.normals : VirtualTextureSystem.shared;
    }

    readonly settings: VirtualTextureSettings;
    private readonly runtime: boolean;
    readonly stats: VirtualTextureStats = {
        textures: 0, poolPages: 0, resident: 0, requested: 0, missing: 0, pending: 0, loaded: 0, evicted: 0, coarse: 0, none: 0, memoryMB: 0, backend: "", overflow: false,
    };

    private constructor(private readonly kind: "bc7" | "bc5" | "generated") {
        this.runtime = kind === "generated";
        this.settings = kind === "bc5" ? VirtualTextureSystem.shared.settings : new VirtualTextureSettings();
        if (this.runtime) {
            const s = this.settings;
            s.poolMB = 64; s.maxTextures = 8; s.pageTableMillions = 0.1; s.maxLoadsPerFrame = 24;
        }
    }

    private ready = false;
    private vts: Vt[] = [];
    private bases: number[] = [];
    private used = 0;
    private tick = 0;
    private tilesPerRow = 0;
    private tiles = 0;
    private pool!: GpuTexture;
    private staging: GpuTexture | null = null;
    private tail!: GpuTexture;
    private table!: GpuBuffer;
    private pageTableBuffer!: GpuBuffer;
    private feedbackBuffer!: GpuBuffer;
    private listBuffer!: GpuBuffer;
    private poolSampler!: GpuSampler;
    private tailSampler!: GpuSampler;
    private pt!: Uint32Array;
    private pageTile!: Int32Array;
    private pageBusy!: Uint8Array;
    private tilePage!: Int32Array;
    private tileState!: Uint8Array;   // 0 free, 1 loading, 2 resident
    private tilePinned!: Uint8Array;
    private tileUsed!: Uint32Array;
    private lruPrev!: Int32Array;
    private lruNext!: Int32Array;
    private lruHead = -1;
    private lruTail = -1;
    private freeTiles: number[] = [];
    private dirty!: Uint8Array;
    private dirtyList: number[] = [];
    private feedbackPipeline: ComputePipeline | null = null;
    private compactPipeline: ComputePipeline | null = null;
    private readPending = false;
    private list: Uint32Array | null = null;
    private pinnedQueue: number[] = [];
    private backends = new Map<number, string>();
    private pendingByTile = 0;
    private wantQueue: number[] = [];
    private wantAt = 0;

    /** True when at least one virtual texture is in use: the renderer then runs the feedback pass. */
    get active(): boolean {
        return this.ready && this.vts.length > 0 && this.settings.enabled;
    }

    /** Heap index of the table the shaders read (it is the `sampler` word of a material slot that holds a virtual texture). */
    get tableIndex(): number {
        return this.table.srvIndex;
    }

    private init(): void {
        if (this.ready) return;
        const s = this.settings;
        if (!this.runtime && !VirtualTextureSystem.configApplied) {
            applyRenderSettings("virtualTextures", VirtualTextureSystem.shared.settings, "poolMB", "maxTextures",
                "pageTableMillions", "maxLoadsPerFrame", "maxPending", "maxUploadsPerFrame", "evictAfterFrames",
                "anisotropy", "lodBias", "feedbackStep", "backend", "enabled");
            VirtualTextureSystem.configApplied = true;
        }
        const bytesPerTexel = this.runtime ? 4 : 1;   // BC7 and BC5 are one byte per texel, the runtime generated pool is RGBA8
        const poolMB = this.kind === "bc7" ? s.poolMB * 2 / 3 : this.kind === "bc5" ? s.poolMB / 3 : s.poolMB;
        const tailBytes = this.runtime ? 21844 : TAIL_BYTES;
        const maxTiles = 113;
        const wanted = Math.max(64, Math.floor((poolMB * 1048576) / (TILE * TILE * bytesPerTexel)));
        this.tilesPerRow = Math.min(maxTiles, Math.ceil(Math.sqrt(wanted)));
        const rows = this.tilesPerRow;   // square: the shader scales both axes with the same 1 / size
        this.tiles = this.tilesPerRow * rows;
        const maxTextures = Math.max(2, Math.min(2048, s.maxTextures));
        const entries = Math.max(1 << 16, Math.floor(s.pageTableMillions * 1e6 * (this.kind === "bc5" ? 0.5 : 1)));
        const name = this.runtime ? "generated virtual texture" : this.kind === "bc5" ? "virtual normal map" : "virtual texture";
        const bcFormat = this.kind === "bc5" ? "bc5unorm" : "bc7unorm";
        if (this.runtime) {
            this.pool = createTexture({ width: this.tilesPerRow * TILE, height: rows * TILE, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.Storage, name: `${name} pool` });
        } else {
            this.pool = createTexture({ width: this.tilesPerRow * TILE, height: rows * TILE, format: bcFormat, usage: TextureUsage.Sampled | TextureUsage.CopyDst | TextureUsage.Streaming, name: `${name} pool` });
            this.staging = createTexture({ width: TILE, height: TILE, format: bcFormat, usage: TextureUsage.CopyDst | TextureUsage.CopySrc, name: `${name} staging` });
        }
        this.tail = createTexture({ width: 64, height: 64, arrayLayers: maxTextures, mipLevels: 7, format: this.runtime ? "rgba8unorm" : bcFormat, usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: `${name} tails` });
        this.poolSampler = createSampler({ filter: "linear", address: "clamp", maxAnisotropy: Math.max(1, Math.min(8, s.anisotropy)), name: "virtual texture pool sampler" });
        this.tailSampler = createSampler({ filter: "linear", address: "repeat", name: "virtual texture tail sampler" });
        this.table = createBuffer({ size: TABLE_HEADER + maxTextures * TABLE_RECORD, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "virtual texture table" });
        this.pageTableBuffer = createBuffer({ size: entries * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "virtual texture page table" });
        this.feedbackBuffer = createBuffer({ size: entries * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "virtual texture feedback" });
        this.listBuffer = createBuffer({ size: (FEEDBACK_CAPACITY + 8) * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc | BufferUsage.CopyDst, name: "virtual texture feedback list" });
        this.pt = new Uint32Array(entries).fill(NO_PAGE);
        this.pageTile = new Int32Array(entries).fill(-1);
        this.pageBusy = new Uint8Array(entries);
        this.dirty = new Uint8Array((entries >> 6) + 1);
        this.tilePage = new Int32Array(this.tiles).fill(-1);
        this.tileState = new Uint8Array(this.tiles);
        this.tilePinned = new Uint8Array(this.tiles);
        this.tileUsed = new Uint32Array(this.tiles);
        this.lruPrev = new Int32Array(this.tiles).fill(-1);
        this.lruNext = new Int32Array(this.tiles).fill(-1);
        for (let t = this.tiles - 1; t >= 0; t--) this.freeTiles.push(t);
        const header = new Uint32Array(16), headerF = new Float32Array(header.buffer);
        header[0] = this.pool.srvIndex; header[1] = this.poolSampler.index; header[2] = this.pageTableBuffer.srvIndex; header[3] = this.tail.srvIndex;
        header[4] = this.tailSampler.index; header[5] = this.tilesPerRow; headerF[6] = 1 / (this.tilesPerRow * TILE); header[7] = Math.max(1, Math.min(8, s.anisotropy)); headerF[8] = s.lodBias;
        this.table.write(header, 0);
        this.stats.poolPages = this.tiles;
        this.stats.memoryMB = (this.tiles * TILE * TILE * bytesPerTexel + entries * 8 + maxTextures * tailBytes + (FEEDBACK_CAPACITY + 8) * 4) / 1048576;
        if (this.runtime) this.stats.backend = "generated";
        this.ready = true;
    }

    /** The slot word of a material slot that holds this texture (registering it on first use), or null when the system is off. */
    slotWord(tex: VirtualTexture): number | null {
        if (!this.settings.enabled) return null;
        this.init();
        let id = tex.slotId;
        if (id < 0) id = this.register(tex);
        return id < 0 ? null : (0xc0000000 | id) >>> 0;
    }

    private register(tex: VirtualTexture): number {
        const maxTextures = Math.max(2, Math.min(2048, this.settings.maxTextures));
        if (this.vts.length >= maxTextures) {
            console.warn(`virtual textures: more than ${maxTextures} textures in use; raise settings.maxTextures (at most 2048). ${tex.name} is drawn without texture.`);
            return -1;
        }
        const width = tex.width, height = tex.height, paged = tex.pagedLevels;
        const flags = (tex.colorSpace === "srgb" ? 1 : 0) | (tex.wrapS === "repeat" ? 2 : 0);   // the texture object decides (the baked flags are its defaults)
        const levelStart: number[] = [], pagesX: number[] = [], pagesY: number[] = [];
        let total = 0;
        for (let l = 0; l < paged; l++) {
            levelStart.push(total);
            pagesX.push(Math.max(1, Math.ceil(Math.max(1, width >> l) / 128)));
            pagesY.push(Math.max(1, Math.ceil(Math.max(1, height >> l) / 128)));
            total += pagesX[l]! * pagesY[l]!;
        }
        if (this.used + total > this.pt.length) {
            console.warn(`virtual textures: the page table is full (${this.pt.length} entries); raise settings.pageTableMillions. ${tex.name} is drawn without texture.`);
            return -1;
        }
        const id = this.vts.length;
        const vt: Vt = { tex, handle: tex.generator ? null : tex.set!.handle(tex.pageFormat), id, width, height, flags, paged, base: this.used, total, levelStart, pagesX, pagesY };
        this.vts.push(vt);
        this.bases.push(vt.base);
        this.used += total;
        tex.slotId = id;
        // Table record: info, first page table word, tail slice, first word of every level.
        const rec = new Uint32Array(16);
        rec[0] = (31 - Math.clz32(width)) | ((31 - Math.clz32(height)) << 5) | (flags << 10) | (paged << 16);
        rec[1] = vt.base; rec[2] = id;
        for (let l = 0; l < paged; l++) rec[3 + l] = levelStart[l]!;
        this.table.write(rec, TABLE_HEADER + id * TABLE_RECORD);
        // The tail is always resident.
        const bytes = tex.generator ? tex.generator.tail() : new Uint8Array(vt.handle!.tail(tex.index));
        const blockBytes = 16;
        let off = 0;
        for (let l = 0; l < 7; l++) {
            const size = tex.generator ? Math.max(1, 64 >> l) ** 2 * 4 : Math.max(1, 16 >> l) ** 2 * blockBytes;
            this.tail.write(bytes.subarray(off, off + size), { mip: l, layer: id });
            off += size;
        }
        if (off !== (tex.generator ? 21844 : TAIL_BYTES)) throw new NovaError("NV-ASSET-0003", "virtual texture tail has the wrong size");
        // The coarsest paged level stays resident; it is the fallback of every other page.
        const top = paged - 1;
        for (let y = 0; y < pagesY[top]!; y++) for (let x = 0; x < pagesX[top]!; x++) this.pinnedQueue.push(vt.base + levelStart[top]! + y * pagesX[top]! + x);
        this.stats.textures = this.vts.length;
        return id;
    }

    private vtOfPage(page: number): Vt {
        let lo = 0, hi = this.bases.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.bases[mid]! <= page) lo = mid; else hi = mid - 1;
        }
        return this.vts[lo]!;
    }

    private levelOf(vt: Vt, local: number): number {
        let l = vt.paged - 1;
        while (l > 0 && vt.levelStart[l]! > local) l--;
        return l;
    }

    private markDirty(page: number): void {
        const chunk = page >> 6;
        if (this.dirty[chunk] === 0) {
            this.dirty[chunk] = 1;
            this.dirtyList.push(chunk);
        }
    }

    private childIndex(vt: Vt, level: number, x: number, y: number, dx: number, dy: number): number {
        const cl = level - 1;
        return vt.base + vt.levelStart[cl]! + (y * 2 + dy) * vt.pagesX[cl]! + (x * 2 + dx);
    }

    /** A page became resident in `tile`: it and the pages below it that were shown from a coarser level now point to it. */
    private mapPage(vt: Vt, level: number, x: number, y: number, tile: number): void {
        const value = ((level << 24) | tile) >>> 0;
        const index = vt.base + vt.levelStart[level]! + y * vt.pagesX[level]! + x;
        this.pt[index] = value;
        this.markDirty(index);
        if (level === 0) return;
        for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
                const cx = x * 2 + dx, cy = y * 2 + dy;
                if (cx >= vt.pagesX[level - 1]! || cy >= vt.pagesY[level - 1]!) continue;
                const ci = this.childIndex(vt, level, x, y, dx, dy);
                const e = this.pt[ci]!;
                if (e === NO_PAGE || e >>> 24 > level) this.propagate(vt, level - 1, cx, cy, value, level);
            }
        }
    }

    private propagate(vt: Vt, level: number, x: number, y: number, value: number, from: number): void {
        const index = vt.base + vt.levelStart[level]! + y * vt.pagesX[level]! + x;
        this.pt[index] = value;
        this.markDirty(index);
        if (level === 0) return;
        for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
                const cx = x * 2 + dx, cy = y * 2 + dy;
                if (cx >= vt.pagesX[level - 1]! || cy >= vt.pagesY[level - 1]!) continue;
                const e = this.pt[this.childIndex(vt, level, x, y, dx, dy)]!;
                if (e === NO_PAGE || e >>> 24 > from) this.propagate(vt, level - 1, cx, cy, value, from);
            }
        }
    }

    /** A page leaves the pool: it and the pages below it that showed it fall back to the parent's entry. */
    private unmapPage(vt: Vt, level: number, x: number, y: number): void {
        const index = vt.base + vt.levelStart[level]! + y * vt.pagesX[level]! + x;
        const old = this.pt[index]!;
        let fallback = NO_PAGE;
        if (level + 1 < vt.paged) fallback = this.pt[vt.base + vt.levelStart[level + 1]! + (y >> 1) * vt.pagesX[level + 1]! + (x >> 1)]!;
        this.pt[index] = fallback;
        this.markDirty(index);
        this.fallBelow(vt, level, x, y, old, fallback);
    }

    private fallBelow(vt: Vt, level: number, x: number, y: number, old: number, fallback: number): void {
        if (level === 0) return;
        for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
                const cx = x * 2 + dx, cy = y * 2 + dy;
                if (cx >= vt.pagesX[level - 1]! || cy >= vt.pagesY[level - 1]!) continue;
                const ci = this.childIndex(vt, level, x, y, dx, dy);
                if (this.pt[ci] !== old) continue;
                this.pt[ci] = fallback;
                this.markDirty(ci);
                this.fallBelow(vt, level - 1, cx, cy, old, fallback);
            }
        }
    }

    // ---- LRU of the resident, unpinned tiles --------------------------------------------------------------------------------

    private lruRemove(t: number): void {
        const p = this.lruPrev[t]!, n = this.lruNext[t]!;
        if (p >= 0) this.lruNext[p] = n; else if (this.lruHead === t) this.lruHead = n; else return;
        if (n >= 0) this.lruPrev[n] = p; else this.lruTail = p;
        this.lruPrev[t] = this.lruNext[t] = -1;
    }

    private lruFront(t: number): void {
        this.lruRemove(t);
        this.lruPrev[t] = -1;
        this.lruNext[t] = this.lruHead;
        if (this.lruHead >= 0) this.lruPrev[this.lruHead] = t;
        this.lruHead = t;
        if (this.lruTail < 0) this.lruTail = t;
    }

    private touch(page: number, vt: Vt, level: number, x: number, y: number): void {
        for (;;) {
            const t = this.pageTile[page]!;
            if (t >= 0 && this.tileState[t] === 2 && this.tilePinned[t] === 0) {
                this.tileUsed[t] = this.tick;
                this.lruFront(t);
            }
            if (level + 1 >= vt.paged) return;
            level++;
            x >>= 1;
            y >>= 1;
            page = vt.base + vt.levelStart[level]! + y * vt.pagesX[level]! + x;
        }
    }

    private takeTile(): number {
        const t = this.freeTiles.pop();
        if (t !== undefined) return t;
        const victim = this.lruTail;
        if (victim < 0 || this.tick - this.tileUsed[victim]! < this.settings.evictAfterFrames) return -1;
        const page = this.tilePage[victim]!;
        const vt = this.vtOfPage(page);
        const local = page - vt.base;
        const level = this.levelOf(vt, local);
        const rel = local - vt.levelStart[level]!;
        this.unmapPage(vt, level, rel % vt.pagesX[level]!, Math.floor(rel / vt.pagesX[level]!));
        this.lruRemove(victim);
        this.pageTile[page] = -1;
        this.tilePage[victim] = -1;
        this.tileState[victim] = 0;
        this.stats.evicted++;
        return victim;
    }

    // ---- per frame ------------------------------------------------------------------------------------------------------------

    private backendOf(set: VtHandle): string {
        let b = this.backends.get(set.id);
        if (b === undefined) {
            try {
                b = set.setBackend(this.settings.backend, this.pool.id);
            } catch (e) {
                if (this.settings.backend === "directstorage") throw e;
                b = "cpu";
            }
            this.backends.set(set.id, b);
            this.stats.backend = b;
        }
        return b;
    }

    /** Once per frame, before anything that samples materials: completed page loads, the pages the last feedback round asked for, page table uploads. */
    update(): void {
        if (!this.ready || this.vts.length === 0) return;
        this.tick++;
        const sets = new Map<VtHandle, number[]>();
        for (const vt of this.vts) if (vt.handle && !sets.has(vt.handle)) sets.set(vt.handle, []);
        // Completed loads.
        let pending = 0;
        for (const set of sets.keys()) {
            if (set.pending === 0) continue;
            for (const tile of set.poll(this.settings.maxUploadsPerFrame, this.staging!.id)) {
                const page = this.tilePage[tile]!;
                if (page < 0 || this.tileState[tile] !== 1) continue;
                const vt = this.vtOfPage(page);
                const local = page - vt.base;
                const level = this.levelOf(vt, local);
                const rel = local - vt.levelStart[level]!;
                this.tileState[tile] = 2;
                this.pageBusy[page] = 0;
                this.pageTile[page] = tile;
                this.tileUsed[tile] = this.tick;
                if (this.tilePinned[tile] === 0) this.lruFront(tile);
                this.mapPage(vt, level, rel % vt.pagesX[level]!, Math.floor(rel / vt.pagesX[level]!), tile);
                this.stats.loaded++;
                this.pendingByTile--;
            }
            pending += set.pending;
        }
        // The feedback round that arrived: touch what is resident, collect what is missing (coarser levels first).
        const wanted = new Map<number, number>();
        if (this.list) {
            const list = this.list;
            this.list = null;
            const count = Math.min(list[0]!, FEEDBACK_CAPACITY);
            let missing = 0;
            for (let i = 0; i < count; i++) {
                const page = list[1 + i]!;
                if (page >= this.used) continue;
                const vt = this.vtOfPage(page);
                const local = page - vt.base;
                const level = this.levelOf(vt, local);
                const rel = local - vt.levelStart[level]!;
                const x = rel % vt.pagesX[level]!, y = Math.floor(rel / vt.pagesX[level]!);
                this.touch(page, vt, level, x, y);
                if (this.pageTile[page]! < 0) {
                    missing++;
                    // The page and the ancestors that are not there either; the coarse ones first so the picture refines from blurry to sharp.
                    let p = page, l = level, px = x, py = y;
                    while (this.pageTile[p]! < 0) {
                        if (!wanted.has(p)) wanted.set(p, l);
                        if (l + 1 >= vt.paged) break;
                        l++; px >>= 1; py >>= 1;
                        p = vt.base + vt.levelStart[l]! + py * vt.pagesX[l]! + px;
                    }
                }
            }
            this.stats.requested = count;
            this.stats.missing = missing;
            this.stats.overflow = list[0]! > FEEDBACK_CAPACITY;
            const samples = list[1 + FEEDBACK_CAPACITY]!;
            this.stats.coarse = samples > 0 ? list[2 + FEEDBACK_CAPACITY]! / samples : 0;
            this.stats.none = samples > 0 ? list[3 + FEEDBACK_CAPACITY]! / samples : 0;
        }
        // Start loads: the pinned pages first, then the wanted ones, coarse to fine.
        const requests = new Map<VtHandle, number[]>();
        let started = 0;
        const start = (page: number, pinned: boolean): boolean => {
            if (this.pageTile[page]! >= 0 || this.pageBusy[page] !== 0) return true;
            if (!pinned && (started >= this.settings.maxLoadsPerFrame || pending + started >= this.settings.maxPending)) return false;
            const tile = this.takeTile();
            if (tile < 0) return false;
            const vt = this.vtOfPage(page);
            const local = page - vt.base;
            const level = this.levelOf(vt, local);
            const rel = local - vt.levelStart[level]!;
            this.tilePage[tile] = page;
            this.tilePinned[tile] = pinned ? 1 : 0;
            const px = rel % vt.pagesX[level]!, py = Math.floor(rel / vt.pagesX[level]!);
            if (!vt.handle) {
                // A runtime generated page is drawn right now (a dispatch recorded before anything samples it this frame) and mapped at once.
                vt.tex.generator!.generate(level, px, py, this.pool, (tile % this.tilesPerRow) * TILE, Math.floor(tile / this.tilesPerRow) * TILE);
                this.tileState[tile] = 2;
                this.pageTile[page] = tile;
                this.tileUsed[tile] = this.tick;
                if (!pinned) this.lruFront(tile);
                this.mapPage(vt, level, px, py, tile);
                this.stats.loaded++;
                started++;
                return true;
            }
            this.tileState[tile] = 1;
            this.pageBusy[page] = 1;
            this.pendingByTile++;
            let r = requests.get(vt.handle);
            if (!r) requests.set(vt.handle, (r = []));
            r.push(vt.tex.index, level, px, py, tile);
            started++;
            return true;
        };
        while (this.pinnedQueue.length > 0) {
            if (!start(this.pinnedQueue[this.pinnedQueue.length - 1]!, true)) break;
            this.pinnedQueue.pop();
        }
        // The wanted pages of the last feedback round stay queued (coarse to fine) until they are loaded or a newer round replaces them, so a round that asks
        // for more pages than one frame may start does not have to wait for the next round for the rest.
        if (wanted.size > 0) {
            this.wantQueue = [...wanted.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
            this.wantAt = 0;
        }
        while (this.wantAt < this.wantQueue.length) {
            if (!start(this.wantQueue[this.wantAt]!, false)) break;
            this.wantAt++;
        }
        for (const [set, r] of requests) {
            this.backendOf(set);
            set.loadPages(this.pool.id, this.tilesPerRow, r);
        }
        this.stats.pending = pending + started;
        this.stats.resident = this.tiles - this.freeTiles.length;
        this.flushPageTable();
    }

    private flushPageTable(): void {
        if (this.dirtyList.length === 0) return;
        const chunks = this.dirtyList.sort((a, b) => a - b);
        let i = 0;
        while (i < chunks.length) {
            let j = i;
            while (j + 1 < chunks.length && chunks[j + 1] === chunks[j]! + 1) j++;
            const from = chunks[i]! * 64, to = Math.min((chunks[j]! + 1) * 64, this.pt.length);
            this.pageTableBuffer.write(this.pt.subarray(from, to), from * 4);
            i = j + 1;
        }
        for (const c of chunks) this.dirty[c] = 0;
        this.dirtyList = [];
    }

    /**
     * The feedback pass: marks the pages the visible pixels need (every `feedbackStep`th pixel in each direction), then collects the marks into a list that is
     * read back (about three frames later, `update` consumes it). Runs after the visibility pass, before the material resolve.
     */
    feedback(inputs: { frame: GpuBuffer; instances: GpuBuffer; materials: GpuBuffer; visibility: GpuTexture; env: GpuBuffer }, size: readonly [number, number], frameIndex: number): void {
        if (!this.active) return;
        const step = Math.max(1, Math.min(8, Math.floor(this.settings.feedbackStep)));
        this.feedbackPipeline ??= createComputePipeline({ file: "nova/vt_feedback.slang", defines: [...BUILTIN_MATERIAL_DEFINES], entry: "main", name: "virtual texture feedback" });
        this.compactPipeline ??= createComputePipeline({ file: "nova/vt_compact.slang", entry: "main", name: "virtual texture feedback collect" });
        this.feedbackPipeline.dispatchThreads({
            frame: inputs.frame, instances: inputs.instances, materials: inputs.materials, visibility: inputs.visibility, env: inputs.env,
            feedback: this.feedbackBuffer.uav, stats: this.listBuffer.uav, statsBase: 1 + FEEDBACK_CAPACITY, size: [size[0], size[1]], frameIndex, step, table: this.table.srvIndex,
        }, [Math.ceil(size[0] / step), Math.ceil(size[1] / step)]);
        if (this.readPending) return;
        this.readPending = true;
        this.compactPipeline.dispatchThreads({ feedback: this.feedbackBuffer.uav, list: this.listBuffer.uav, count: this.used, capacity: FEEDBACK_CAPACITY, pad: [0, 0] }, [this.used, 1]);
        void this.listBuffer.read(0, (FEEDBACK_CAPACITY + 8) * 4).then((raw) => {
            this.list = new Uint32Array(raw);
            this.readPending = false;
        }, () => {
            this.readPending = false;
        });
        // The counters and the count start from zero for the next round (recorded after the read, so this round still sees them).
        this.listBuffer.write(new Uint32Array(1 + 0), 0);
        this.listBuffer.write(new Uint32Array(4), (1 + FEEDBACK_CAPACITY) * 4);
    }

    /** Releases the GPU memory (virtual textures become invalid). */
    dispose(): void {
        if (!this.ready) return;
        for (const r of [this.pool, ...(this.staging ? [this.staging] : []), this.tail, this.table, this.pageTableBuffer, this.feedbackBuffer, this.listBuffer, this.poolSampler, this.tailSampler]) r.dispose();
        this.feedbackPipeline?.dispose(); this.compactPipeline?.dispose();
        this.ready = false;
        this.vts = [];
        if (this.kind === "generated") VirtualTextureSystem.generatedInstance = null;
        else if (this.kind === "bc5") VirtualTextureSystem.normalsInstance = null;
        else VirtualTextureSystem.instance = null;
    }
}
