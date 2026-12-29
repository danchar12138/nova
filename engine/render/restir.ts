import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// ReSTIR DI for the hybrid renderer: direct light from very many small lights (a LightCloud of point lights) and from the
// triangles of emissive meshes, sampled with spatiotemporal reservoir resampling and ray traced shadows. Shaders: restir_grid, restir_a, restir_b
// (design notes at the top of nova/restirdata.slang). Own implementation of the algorithm (Bitterli et al. 2020); no RTXDI SDK.
import { applyRenderSettings, validateRenderSettings } from "./settings";
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture,
} from "../gpu";
import { Matrix4 } from "../math/matrix";
import { BackSide, DoubleSide } from "../scene/material";
import type { LightCloud } from "../scene/lightcloud";
import { InstancedMesh, type Mesh } from "../scene/mesh";

/** The emissive part of the standard / physical materials (the base `Material` has none). */
export type EmissiveMaterial = { emissive: { r: number; g: number; b: number }; emissiveIntensity: number };

const GRID_X = 64, GRID_Y = 32, GRID_Z = 64;
const MAX_LOCAL_EDITS = 64;

// Test each tile against the sphere in homogeneous clip space. No division by w:
// the same bounds work across the eye plane and for parallel cameras.
function lightTiles(mask: [number, number], data: Float32Array, offset: number, m: number[], width: number, height: number): void {
    const x = data[offset]!, y = data[offset+1]!, z = data[offset+2]!, r = data[offset+3]!;
    if (!(r > 0 && Number.isFinite(x+y+z+r))) { mask[0] = mask[1] = 0xffffffff; return; }
    const intersects = (axis: number, sign: number, w: number): boolean => {
        const a = sign*m[axis]! + w*m[3]!, b = sign*m[axis+4]! + w*m[7]!, c = sign*m[axis+8]! + w*m[11]!;
        return a*x + b*y + c*z + sign*m[axis+12]! + w*m[15]! >= -r*Math.sqrt(a*a+b*b+c*c);
    };
    // Include neighbouring samples used by reconstruction and spatial filtering.
    const dx = 32/width, dy = 32/height;
    let columns = 0;
    for (let i = 0; i < 8; i++) if (intersects(0,1,1-i/4+dx) && intersects(0,-1,(i+1)/4-1+dx)) columns |= 1 << i;
    if (!columns) return;
    for (let i = 0; i < 8; i++) if (intersects(1,-1,1-i/4+dy) && intersects(1,1,(i+1)/4-1+dy)) {
        const k = i < 4 ? 0 : 1;
        mask[k] = (mask[k] | (columns << ((i%4)*8))) >>> 0;
    }
}

/**
 * Settings of ReSTIR DI (`renderer.restir`).
 *
 * @example
 * renderer.restir.candidates = 16;   // more candidates per pixel: less noise, more cost
 */
export class RestirSettings {
    /** Whether the light cloud and emissive meshes light the scene. */
    enabled = true;
    /** Candidate budget per shaded surface and frame. Grid cells with up to
     * min(64, 8 × candidates) entries prefilter by range and emitter facing. When all candidates are evaluated and at most two points contribute,
     * each gets a visibility ray. Deterministic shadows retain sharp detail. Independent edge samples can then
     * spend two rays instead of one. Larger sets and area lights use sampling. Only the guide can reuse history. */
    candidates = 8;
    /** Grid cell edge in meters. Larger lights visit more cells. The camera grid spans 64 × 32 × 64 cells. */
    cellSize = 4;
    /** Light indices per cell. Overflow or out-of-grid receivers sample the entire source set at the same candidate budget, increasing variance in sparse scenes. */
    lightsPerCell = 96;
    /** Radius in pixels of the spatial reuse. */
    spatialRadius = 14;
    /** The temporal history counts at most this many samples. */
    maxHistory = 96;
    /** Sample mesh emission on the side selected by the material, including mirrored instances and double-sided faces.
     * Each submitted triangle per instance occupies 64 bytes of packed data on both CPU and GPU before allocation slack.
     * Inspect GraphicsSnapshot.restirEmissiveTriangles for submitted count and GraphicsSnapshot.restirEmissiveUploadBytes
     * for changed records. Stable instance slots reuse InstancedMesh.addUpdateRange and setMatrixAt edits. */
    emissiveMeshes = true;
    /** Range in meters of an emissive triangle's light. */
    emissiveRange = 8;

    constructor() {
        applyRenderSettings("restir", this);
    }
}

interface RestirInputs {
    nrd: boolean;
    frame: GpuBuffer;
    instances: GpuBuffer;
    materials: GpuBuffer;
    lights: GpuBuffer;
    env: GpuBuffer;
    visibility: GpuTexture;
    dfg: GpuTexture;
    linearClamp: GpuSampler;
    tlas: unknown;
}

/**
 * ReSTIR direct lighting for very many small lights: `update` gathers the lights, `run` resamples them with ray traced shadows and `outputs` gives the diffuse and specular results.
 *
 * @example
 * const restir = new RestirDI();
 * restir.update(lightClouds, emissiveMeshes);   // gathers the lights
 * if (restir.active) console.log(restir.lightCount);
 */
export class RestirDI {
    readonly settings = new RestirSettings();
    private params: GpuBuffer | null = null;
    private cloudPos: GpuBuffer | null = null;
    private cloudCol: GpuBuffer | null = null;
    private tris: GpuBuffer | null = null;
    private cellCount: GpuBuffer | null = null;
    private cellLights: GpuBuffer | null = null;
    private table: GpuBuffer | null = null;
    private reservoirA: GpuBuffer | null = null;
    private reservoirs: [GpuBuffer | null, GpuBuffer | null] = [null, null];
    private geom: [GpuTexture | null, GpuTexture | null] = [null, null];
    private diffuse: GpuTexture | null = null;
    private specular: GpuTexture | null = null;
    private sizeKey = "";
    private cellsKey = "";
    private parity = 0;
    private fresh = true;
    private cloudCount = 0;
    private triCount = 0;
    private cloudVersions = "";
    private readonly edits = new Float32Array(MAX_LOCAL_EDITS * 16);
    private editCount = 0;
    private editBuffer?: GpuBuffer;
    private historyConfidence?: GpuTexture;
    private confidencePass?: ComputePipeline;
    get confidence(): GpuTexture | undefined { return this.ran && this.editCount ? this.historyConfidence : undefined; }
    private positions = new Float32Array(0);
    private colors = new Float32Array(0);
    /** Defined only for point data edits with unchanged light layout and sampling. */
    changedTiles?: [number, number];
    private lightLayout = "";
    private sampling = "";
    /** Changes with uploaded light data and sampling settings, independent of camera jitter. */
    inputRevision = 0;
    private emitterState: {key: string; version: number; start: number; count: number}[] = [];
    /** Bytes submitted by actual triangle buffer writes during the latest update. */
    emitterUploadBytes = 0;
    private triData = new Float32Array(0);
    private pipelines: { clear: ComputePipeline; insert: ComputePipeline; a: ComputePipeline; b: ComputePipeline; touch: ComputePipeline } | null = null;

    /** Packed area emitters, including instance copies. */
    get emissiveTriangles(): number { return this.triCount; }
    /** Total current point and area emitters. */
    get lightCount(): number { return this.cloudCount + this.triCount; }
    /** True when this frame has lights for ReSTIR to sample. */
    get active(): boolean { return this.settings.enabled && this.lightCount > 0; }
    /** Heap indices of diffuse and specular light and the grid table (read by the resolve pass), or null when inactive. */
    get outputs(): [number, number, number] | null {
        return this.active && this.diffuse && this.specular && this.table
            ? [this.diffuse.srvIndex, this.specular.srvIndex, this.table.srvIndex] : null;
    }

    /** Gathers the lights of the frame: uploads the clouds (when they changed) and the emissive triangles. */
    update(clouds: LightCloud[], emissive: Mesh[], view?: Matrix4, width = 0, height = 0): void {
        this.changedTiles = undefined;
        this.emitterUploadBytes = 0;
        this.editCount = 0;
        const s = this.settings;
        this.cloudPos ??= this.ensureBuffer(null, 16, 16, "nova restir cloud positions");
        this.cloudCol ??= this.ensureBuffer(null, 16, 16, "nova restir cloud colors");
        this.tris ??= this.ensureBuffer(null, 64, 16, "nova restir triangles");
        let total = 0;
        for (const c of clouds) total += c.count;
        const versions = clouds.map((c) => `${c.id}:${c.version}:${c.count}`).join(",");
        if (total !== this.cloudCount || versions !== this.cloudVersions) {
            let dirty = total !== this.cloudCount;
            if (dirty) {
                this.positions = new Float32Array(total * 4);
                this.colors = new Float32Array(total * 4);
            }
            const mask: [number, number] = [0, 0];
            // Bound CPU projection work. Dense edits revert to ordinary whole-frame rejection.
            let local = !!(!dirty && view && width && height);
            let offset = 0;
            for (const cloud of clouds) {
                const p = cloud.positions, c = cloud.colors;
                for (let i = 0; i < p.length && local; i += 4) {
                    const j = offset+i;
                    if (p[i] === this.positions[j] && p[i+1] === this.positions[j+1] && p[i+2] === this.positions[j+2] && p[i+3] === this.positions[j+3] &&
                        c[i] === this.colors[j] && c[i+1] === this.colors[j+1] && c[i+2] === this.colors[j+2] && c[i+3] === this.colors[j+3]) continue;
                    dirty = true;
                    if (this.editCount === MAX_LOCAL_EDITS) { local = false; break; }
                    lightTiles(mask, this.positions, j, view!.elements, width, height);
                    lightTiles(mask, p, i, view!.elements, width, height);
                    const at = this.editCount++ * 16;
                    this.edits.set(this.positions.subarray(j,j+4), at);
                    this.edits.set(this.colors.subarray(j,j+4), at+4);
                    this.edits.set(p.subarray(i,i+4), at+8);
                    this.edits.set(c.subarray(i,i+4), at+12);
                }
                this.positions.set(p, offset);
                this.colors.set(c, offset);
                offset += p.length;
            }
            if (dirty || !local) {
                if (local) this.changedTiles = mask;
                this.inputRevision++;
                this.cloudPos = this.ensureBuffer(this.cloudPos, Math.max(1, total) * 16, 16, "nova restir cloud positions");
                this.cloudCol = this.ensureBuffer(this.cloudCol, Math.max(1, total) * 16, 16, "nova restir cloud colors");
                if (total) { this.cloudPos.write(this.positions); this.cloudCol.write(this.colors); }
            }
            this.cloudCount = total;
            this.cloudVersions = versions;
        }
        // Emissive meshes: re-gathered only when a mesh, its transform, geometry or material changed.
        const list = s.emissiveMeshes ? emissive : [];
        const sampling = s.enabled ? `${s.cellSize}:${s.lightsPerCell}:${s.candidates}:${s.spatialRadius}:${s.maxHistory}` : "";
        if (sampling !== this.sampling) { this.changedTiles = undefined; this.inputRevision++; this.sampling = sampling; this.fresh = true; }
        // Reservoir indices refer to the concatenated point and triangle arrays. Invalidate on
        // topology or order changes, while preserving reuse for moving lights with stable IDs.
        const layout = clouds.map(c => `${c.id}:${c.count}`).join(",") + "|" +
            list.map(m => `${m.id}:${m.geometry.id}:${m.geometry.version}:${m instanceof InstancedMesh ? m.count : 1}`).join(",");
        if (layout !== this.lightLayout) { this.changedTiles = undefined; this.inputRevision++; this.fresh = true; this.lightLayout = layout; }
        this.updateEmitters(list);
    }

    private updateEmitters(meshes: Mesh[]): void {
        const range = this.settings.emissiveRange;
        if (!meshes.length && !this.triCount) return;
        let total = 0;
        const previous = this.emitterState;
        const batches = meshes.flatMap(mesh => {
            const g = mesh.geometry, pos = g.getAttribute("position");
            if (!pos) return [];
            const idx = g.index, triangles = Math.floor((idx ? idx.count : pos.count) / 3);
            const instanced = mesh instanceof InstancedMesh ? mesh : null;
            const copies = instanced ? instanced.count : 1;
            const m = mesh.material as unknown as EmissiveMaterial;
            const er = m.emissive.r * m.emissiveIntensity, eg = m.emissive.g * m.emissiveIntensity, eb = m.emissive.b * m.emissiveIntensity;
            const key = [mesh.id, mesh.worldVersion, g.id, g.version, triangles, mesh.material.side, er, eg, eb, range].join(":");
            const state = {key, version: instanced?.instanceVersion ?? 0, start: total, count: triangles * copies};
            total += state.count;
            return [{mesh, pos, idx, triangles, instanced, copies, er, eg, eb, state}];
        });
        const full = !this.tris || this.tris.disposed || this.tris.size < total * 64 || total * 16 > this.triData.length;
        if (!full && total === this.triCount && previous.length === batches.length && batches.every(({state}, i) => {
            const old = previous[i]!;
            return old.key === state.key && old.version === state.version && old.count === state.count;
        })) return;
        this.changedTiles = undefined;
        this.inputRevision++;
        // If packing or any upload fails, no partial layout may be reused on retry.
        this.emitterState = [];
        if (total * 16 > this.triData.length) this.triData = new Float32Array(total * 16);
        const out = this.triData;
        this.tris = this.ensureBuffer(this.tris, Math.max(1, total) * 64, 16, "nova restir triangles");
        let start = 0, end = 0;
        const flush = (): void => {
            if (start === end) return;
            const data = out.subarray(start * 16, end * 16);
            this.tris!.write(data, start * 64);
            this.emitterUploadBytes += data.byteLength;
        };
        for (const [index, {mesh, pos, idx, triangles, instanced, copies, er, eg, eb, state}] of batches.entries()) {
            const old = previous[index];
            let changed: number[] | undefined;
            if (!full && old && old.key === state.key && old.start === state.start && old.count === state.count) {
                if (old.version === state.version) continue;
                const edits = instanced?.changesSince(old.version);
                if (edits) changed = edits.filter(i => i < copies).sort((a,b) => a-b);
            }
            const pa = pos.array, stride = pos.itemSize;
            const base = mesh.matrixWorld.elements;
            const transform = new Matrix4(), e = transform.elements;
            const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0];
            for (let i = 0; i < (changed?.length ?? copies); i++) {
                const k = changed ? changed[i]! : i;
                let n = state.start + k * triangles;
                // Coalesce adjacent writes, including contiguous runs spanning mesh boundaries.
                if (end !== n) { flush(); start = n; }
                end = n + triangles;
                if (instanced) {
                    // world * instance (column-major)
                    const im = instanced.instanceMatrix, o = k * 16;
                    for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
                        let sum = 0;
                        for (let j = 0; j < 4; j++) sum += base[j * 4 + row]! * im[o + col * 4 + j]!;
                        e[col * 4 + row] = sum;
                    }
                } else for (let q = 0; q < 16; q++) e[q] = base[q]!;
                // Store the emitting side with the radiance. World edges already include the mirror.
                const facing = mesh.material.side === DoubleSide ? 0 :
                    (mesh.material.side === BackSide ? -1 : 1) * (transform.determinant() < 0 ? -1 : 1);
                const world = (v: number, out3: number[]): void => {
                    const x = pa[v * stride]!, y = pa[v * stride + 1]!, z = pa[v * stride + 2]!;
                    out3[0] = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!;
                    out3[1] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!;
                    out3[2] = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
                };
                for (let t = 0; t < triangles; t++) {
                    const i0 = idx ? idx.array[t * 3]! : t * 3, i1 = idx ? idx.array[t * 3 + 1]! : t * 3 + 1, i2 = idx ? idx.array[t * 3 + 2]! : t * 3 + 2;
                    world(i0, a); world(i1, b); world(i2, c);
                    const o = n * 16;
                    out[o] = a[0]!; out[o + 1] = a[1]!; out[o + 2] = a[2]!; out[o + 3] = range;
                    out[o + 4] = er; out[o + 5] = eg; out[o + 6] = eb; out[o + 7] = facing;
                    out[o + 8] = b[0]! - a[0]!; out[o + 9] = b[1]! - a[1]!; out[o + 10] = b[2]! - a[2]!; out[o + 11] = 0;
                    out[o + 12] = c[0]! - a[0]!; out[o + 13] = c[1]! - a[1]!; out[o + 14] = c[2]! - a[2]!; out[o + 15] = 0;
                    n++;
                }
            }
        }
        flush();
        this.triCount = total;
        this.emitterState = batches.map(batch => batch.state);
    }

    private ensureBuffer(buf: GpuBuffer | null, bytes: number, stride: number, name: string): GpuBuffer {
        if (buf && !buf.disposed && buf.size >= bytes) return buf;
        if (buf && !buf.disposed) buf.dispose();
        const elements = Math.max(4, Math.ceil((bytes * 1.25) / stride));
        return createBuffer({ size: elements * stride, stride, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
    }

    private ensureTargets(width: number, height: number): void {
        const s = this.settings;
        const key = `${width}x${height}`;
        if (key !== this.sizeKey) {
            for (const r of [this.reservoirs[0], this.reservoirs[1], this.reservoirA]) r?.dispose();
            for (const t of [this.geom[0], this.geom[1], this.diffuse, this.specular]) t?.dispose();
            this.historyConfidence?.dispose();
            this.historyConfidence = undefined;
            const bytes = width * height * 32;
            const make = (name: string): GpuBuffer => createBuffer({ size: bytes, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
            this.reservoirA = make("nova restir reservoir A");
            this.reservoirs = [make("nova restir reservoir 0"), make("nova restir reservoir 1")];
            const tex = (format: string, name: string): GpuTexture => createTexture({ width, height, format, usage: TextureUsage.Sampled | TextureUsage.Storage, name });
            this.geom = [tex("rgba32uint", "nova restir geometry 0"), tex("rgba32uint", "nova restir geometry 1")];
            this.diffuse = tex("rgba16float", "nova restir diffuse");
            this.specular = tex("rgba16float", "nova restir specular");
            this.sizeKey = key;
            this.fresh = true;
        }
        const cellsKey = `${s.lightsPerCell}`;
        if (cellsKey !== this.cellsKey || !this.cellCount) {
            this.cellCount?.dispose();
            this.cellLights?.dispose();
            const cells = GRID_X * GRID_Y * GRID_Z + 1; // final list holds unbounded emitters
            this.cellCount = createBuffer({ size: cells * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova restir cell counts" });
            this.cellLights = createBuffer({ size: cells * s.lightsPerCell * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova restir cell lights" });
            this.params ??= createBuffer({ size: 64, stride: 64, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova restir params" });
            this.table ??= createBuffer({ size: 64, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova restir table" });
            this.cellsKey = cellsKey;
        }
    }

    /** Builds the light grid and runs the two ReSTIR passes; the results are read through {@link outputs}. */
    run(inputs: RestirInputs, size: readonly [number, number], camera: readonly [number, number, number]): void {
        this.ran = false;
        validateRenderSettings("restir", this.settings);
        if (!this.active) return;
        const s = this.settings;
        const [width, height] = size;
        this.ensureTargets(width, height);
        this.pipelines ??= {
            clear: createComputePipeline({ file: "nova/restir_grid.slang", entry: "clearGrid", name: "nova restir clear" }),
            insert: createComputePipeline({ file: "nova/restir_grid.slang", entry: "insertLights", name: "nova restir insert" }),
            a: createComputePipeline({ file: "nova/restir_a.slang", defines: [...BUILTIN_MATERIAL_DEFINES], entry: "main", name: "nova restir A" }),
            b: createComputePipeline({ file: "nova/restir_b.slang", defines: [...BUILTIN_MATERIAL_DEFINES], entry: "main", name: "nova restir B" }),
            touch: createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" }),
        };
        const pl = this.pipelines;
        const cur = this.parity, prev = 1 - this.parity;
        if (!inputs.nrd || this.fresh || !this.changedTiles) this.editCount = 0;
        if (this.editCount) {
            this.editBuffer ??= this.ensureBuffer(null, this.edits.byteLength, 16, "nova restir light edits");
            this.editBuffer.write(this.edits.subarray(0, this.editCount * 16));
            this.historyConfidence ??= createTexture({width, height, format:"r8unorm", usage: TextureUsage.Sampled | TextureUsage.Storage, name:"nova light confidence"});
            this.confidencePass ??= createComputePipeline({file:"nova/restir_confidence.slang", entry:"main", name:"nova light confidence"});
            this.confidencePass.dispatchThreads({previous: this.geom[prev]!, edits: this.editBuffer, count: this.editCount,
                output: this.historyConfidence.uav, size:[width,height]}, [width,height]);
        }
        // Grid: camera centered, snapped to whole cells.
        const cell = s.cellSize;
        const origin = [
            Math.floor((camera[0] - (GRID_X * cell) / 2) / cell) * cell,
            Math.floor((camera[1] - (GRID_Y * cell) / 2) / cell) * cell,
            Math.floor((camera[2] - (GRID_Z * cell) / 2) / cell) * cell,
        ];
        const pf = new Float32Array(16), pu = new Uint32Array(pf.buffer);
        pf.set([origin[0]!, origin[1]!, origin[2]!, cell]);
        pu.set([GRID_X, GRID_Y, GRID_Z, s.lightsPerCell, this.cloudCount, this.triCount, s.candidates, this.fresh ? 1 : 0], 4);
        pf.set([s.spatialRadius, s.maxHistory, 60000, 0], 12);
        this.params!.write(pf);
        const t = new Uint32Array(16).fill(0xffffffff);
        t[0] = this.params!.srvIndex; t[1] = this.cloudPos!.srvIndex; t[2] = this.cloudCol!.srvIndex; t[3] = this.tris!.srvIndex;
        t[4] = this.cellCount!.srvIndex; t[5] = this.cellLights!.srvIndex;
        t[6] = this.reservoirs[prev]!.srvIndex; t[7] = this.geom[prev]!.srvIndex;
        t[8] = this.reservoirA!.srvIndex; t[9] = this.geom[cur]!.srvIndex;
        this.table!.write(t);

        const touch = (r: GpuBuffer | GpuTexture): void => pl.touch.dispatch({ buffer: r }, [1]);
        for (const r of [this.params!, this.cloudPos!, this.cloudCol!, this.tris!]) touch(r);
        const cells = GRID_X * GRID_Y * GRID_Z + 1; // final list holds unbounded emitters
        const gridParams = { params: this.params, cloudPos: this.cloudPos, tris: this.tris, cellCount: this.cellCount!.uav, cellLights: this.cellLights!.uav };
        pl.clear.dispatchThreads(gridParams, [cells]);
        // Keep each row within the GPU dispatch limit. Full rows divide evenly into thread groups.
        const row = Math.min(65536, this.lightCount);
        pl.insert.dispatchThreads({...gridParams, row}, [row, Math.ceil(this.lightCount / row)]);
        for (const r of [this.cellCount!, this.cellLights!, this.reservoirs[prev]!, this.geom[prev]!]) touch(r);
        pl.a.dispatchThreads({
            frame: inputs.frame, instances: inputs.instances, materials: inputs.materials, lights: inputs.lights, env: inputs.env, visibility: inputs.visibility,
            dfg: inputs.dfg, linearClamp: inputs.linearClamp, tlas: inputs.tlas, table: this.table,
            reservoirOut: this.reservoirA!.uav, geomOut: this.geom[cur]!.uav,
        }, [width, height]);
        for (const r of [this.reservoirA!, this.geom[cur]!]) touch(r);
        pl.b.dispatchThreads({
            frame: inputs.frame, instances: inputs.instances, materials: inputs.materials, lights: inputs.lights, env: inputs.env,
            dfg: inputs.dfg, linearClamp: inputs.linearClamp, tlas: inputs.tlas, table: this.table,
            visibility: inputs.visibility, outDiffuse: this.diffuse!.uav, outSpecular: this.specular!.uav, reservoirOut: this.reservoirs[cur]!.uav,
        }, [width, height]);
        // The resolve pass reads the results as shader resources.
        touch(this.diffuse!);
        touch(this.specular!);
        this.parity = prev;
        this.fresh = false;
        this.ran = true;
    }

    /** True when {@link run} produced this frame's results. */
    ran = false;

    /** Forget the temporal history (after a camera cut). */
    reset(): void { this.fresh = true; }

    dispose(): void {
        if (this.pipelines) for (const pipeline of Object.values(this.pipelines)) pipeline.dispose();
        this.pipelines = null;
        this.editBuffer?.dispose(); this.historyConfidence?.dispose(); this.confidencePass?.dispose();
        this.editBuffer = this.historyConfidence = this.confidencePass = undefined;
        this.editCount = 0;
        for (const b of [this.params, this.cloudPos, this.cloudCol, this.tris, this.cellCount, this.cellLights, this.table, this.reservoirA, this.reservoirs[0], this.reservoirs[1]]) b?.dispose();
        for (const t of [this.geom[0], this.geom[1], this.diffuse, this.specular]) t?.dispose();
        this.params = this.cloudPos = this.cloudCol = this.tris = this.cellCount = this.cellLights = this.table = this.reservoirA = null;
        this.reservoirs = [null, null];
        this.geom = [null, null];
        this.diffuse = this.specular = null;
        this.sizeKey = this.cellsKey = this.cloudVersions = this.lightLayout = "";
        this.positions = this.colors = new Float32Array(0);
        this.emitterState = [];
        this.triData = new Float32Array(0);
        this.emitterUploadBytes = 0;
        this.cloudCount = this.triCount = 0;
        this.ran = false;
        this.reset();
    }
}
