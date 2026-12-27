import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// Caustics : light that mirrors, polished metals, glass and water focus onto diffuse surfaces. Shadow rays cannot find that light (the sun and the
// lamps are delta sources behind a chain of specular events), so every frame photons leave the lights towards the "casters" of the scene, follow the chain of
// reflections and refractions and deposit their flux in a world-space map (nova/caustic.slang); the lighting of the hybrid and raster modes reads the map as one more
// direct light term. Shaders: shaders/nova/caustic*.slang. The map costs nothing in a scene without casters: no buffers, no passes.
import { NovaError } from "../errors";
import { renderConfig } from "../app";
import { BufferUsage, ComputePipeline, GpuBuffer, createBuffer, createComputePipeline } from "../gpu";
import type { Material } from "../scene/material";
import { InstancedMesh, type Mesh } from "../scene/mesh";
import type { ReferenceFogInputs } from "./reference";

/**
 * Roughness up to which a metal is a caster (a smoother one is lit by photons; a rougher one by the sun's next event estimate); equals `kCausticMaxRoughness` of nova/caustic.
 * @example
 * const satin = new MeshStandardMaterial({ metalness: 1, roughness: CAUSTIC_MAX_ROUGHNESS + 0.05 });   // rougher than the limit: no caustic caster
 * isCausticCaster(satin);   // false
 */
export const CAUSTIC_MAX_ROUGHNESS = 0.15;
const EMITTER_FLOATS = 20;
const MAX_EMITTERS = 256;
/** Entries of the block mask (one per 8 x 8 x 8 voxels around live voxels, hashed): a lookup far from any caustic ends there. */
const MASK_SIZE = 1 << 18;
// A single row of 2^22 threads at 64 per group would exceed the D3D12 X limit. Match the row stride in both passes.
const ROW = 65536;
function dispatchSize(count: number): [number, number] { return [Math.min(count, ROW), Math.ceil(count / ROW)]; }

function integer(name: string, n: number, min: number, max: number): void {
    if (!Number.isInteger(n) || n < min || n > max) throw new NovaError("NV-RENDER-0001", `caustics ${name} must be an integer in [${min}, ${max}]`);
}

function distance(name: string, n: number): void {
    if (typeof n !== "number" || !Number.isFinite(Math.fround(n)) || Math.fround(n) <= 0) throw new NovaError("NV-RENDER-0001", `caustics ${name} must be positive finite float32 meters`);
}
const MAX_SUN_CASTERS = 48;
const MAX_LIGHTS = 8;
const CASTERS_PER_LIGHT = 24;

/** An axis aligned box (meters, world space) of a caster. */
export interface CausticBox {
    min: [number, number, number];
    max: [number, number, number];
}

/** A point or spot light as the photon sources see it (the index is the light's place in the renderer's light buffer). */
export interface CausticLight {
    index: number;
    position: [number, number, number];
    /** Candela per channel. */
    color: [number, number, number];
    range: number;
    spot: boolean;
    /** The way a spot light shines (unit). */
    direction: [number, number, number];
    cosOuter: number;
    cosInner: number;
}

/** @internal One directional source on the photon emission plane. */
export interface CausticSun {
    toSun: [number, number, number];
    color: [number, number, number];
    /** Angular radius in radians of the scene light, used to pad the reference emission plane. */
    angularRadius?: number;
    /** The atmospheric source's angular radius in radians. Undefined for a scene DirectionalLight. */
    atmosphereRadius?: number;
}

/** What `Caustics.update` needs of the scene. */
export interface CausticScene {
    /** The scene sun: direction toward it (unit) and illuminance (lux, per channel). */
    sun: CausticSun | null;
    /** The extraterrestrial sun when the offline atmosphere supplies it. */
    atmosphereSun?: CausticSun;
    lights: CausticLight[];
    /** Bounding spheres of every instance: `store[i * stride + offset .. + 3]` = x, y, z, radius (the sun's emission plane lies beyond all of them). */
    spheres: { store: Float32Array; stride: number; offset: number; count: number };
}

/** The statistics of the caustic map (`renderer.caustics.stats`). */
export interface CausticStats {
    /** Casters in the scene (meshes with a mirror, polished metal or glass material). */
    casters: number;
    /** Photon emitters built from them (sun rectangles and light cones). */
    emitters: number;
    /** Photons launched last frame (0 when the map did not run). */
    photons: number;
    /** The map ran last frame. */
    active: boolean;
}

type Cls = 0 | 1;   // 0: not a caster, 1: caster

/**
 * Whether a material makes a mesh a caster: a mirror like metal (`metalness` > 0.5, `roughness` ≤ 0.15) or a transmissive material (`transmission` > 0.5).
 * @example
 * isCausticCaster(new MeshPhysicalMaterial({ transmission: 1, ior: 1.5 }));              // true: glass
 * isCausticCaster(new MeshStandardMaterial({ metalness: 1, roughness: 0.02 }));         // true: chrome
 * isCausticCaster(new MeshStandardMaterial({ color: 0x808080, roughness: 0.8 }));       // false: a diffuse receiver
 */
export function isCausticCaster(material: Material): boolean {
    const m = material as unknown as Record<string, number | undefined>;
    const transmission = m.transmission ?? m.transmissionWeight ?? 0;
    if (transmission > 0.5) return true;
    const metalness = m.metalness ?? m.baseMetalness ?? 0;
    const roughness = m.roughness ?? m.specularRoughness ?? 1;
    return metalness > 0.5 && roughness <= CAUSTIC_MAX_ROUGHNESS;
}

/**
 * The photon map of caustics (`renderer.caustics`): active in `mode=hybrid`, in `mode=raster` with ray tracing and in the path tracers (`pt`, `reference`), only for
 * scenes that contain casters (a mirror, polished metal, glass or water mesh) and lights that can reach them: the sun and up to eight point or spot lights. Every
 * frame `photons` photons are traced from the lights through the chains of reflections and refractions of the casters; where one lands on a diffuse surface its
 * flux is deposited in a hashed world-space voxel map (edge `cellSize` near the camera, doubling beyond `lodDistance`), averaged over `history` frames and read as
 * a direct light term by the lighting. The reference tracer fills a denser map (`referencePhotons`, `referenceCellSize`). A scene whose caustics cover more than
 * `capacity` voxels (`capacity` x `cellSize`^2 square meters at the finest level: 236 m2 by default) drops the photons that find no free voxel: raise `capacity`.
 *
 * @effect 模拟光线经透明物体折射后汇聚的亮斑。Concentrate refracted light into bright patterns on receiving surfaces.
 * @example
 * renderer.mode = "hybrid";
 * renderer.caustics.enabled = true;       // default: automatic, on whenever the scene has a caster and a light that reaches it
 * renderer.caustics.photons = 524288;     // smoother caustics for more GPU time (default 131072)
 * renderer.caustics.cellSize = 0.02;      // finer voxels (meters) near the camera: sharper caustic edges, more photons needed
 */
export class Caustics {
    /** Use the map (ctl `render.caustics`, nova.json `render.caustics`). Default true: it still costs nothing unless the scene has a caster and a light reaching it. */
    enabled = (renderConfig.extra.caustics as boolean | undefined) ?? true;
    /** Photons per frame (default 131072, integer 1..4294901760). */
    photons = (renderConfig.extra.causticPhotons as number | undefined) ?? (1 << 17);
    /** Edge of the finest voxel in meters (default 0.03). */
    cellSize = 0.03;
    /** Distance from the camera in meters up to which the finest voxel is used; farther out the voxel doubles with every doubling of the distance (default 8). */
    lodDistance = 8;
    /** Frames the running average of a voxel spans (default 32): lower follows moving lights and casters faster, higher is smoother. */
    history = 32;
    /** Frames without a photon after which a voxel is dropped (default 60). */
    staleFrames = 60;
    /** Entries of the hash, 1024..2^26, rounded up to a power of two (default 262144 = 16 MB; it holds 236 m2 of caustics at the finest cell). Changing it re-allocates and clears the map. */
    capacity = 1 << 18;
    /** `mode=reference`: photons per dispatch (default 4194304, integer 1..4294901760). The reference tracer accumulates photons without forgetting, so its caustics converge like its samples do. */
    referencePhotons = 1 << 22;
    /** `mode=reference`: entries of the hash, 1024..2^26 rounded up to a power of two (default 1048576 = 64 MB: the reference voxels are small). */
    referenceCapacity = 1 << 20;
    /** `mode=reference`: edge of the finest voxel in meters (default 0.015: finer than the real-time map, so the reference does not hide its blur). */
    referenceCellSize = 0.015;
    /** `mode=reference`: dispatches of photons before the first sample of a view (default 16, 67 million photons), then one per frame. */
    referenceBurst = 16;
    /** Longest chain of specular events of a photon, 1..32 (default 10: a glass body takes two, a hall of mirrors as many as it has mirrors). */
    maxSteps = 10;

    private keys: GpuBuffer | null = null;
    private accum: GpuBuffer | null = null;
    private data: GpuBuffer | null = null;
    private age: GpuBuffer | null = null;
    private mask: GpuBuffer | null = null;
    private emitterBuffer: GpuBuffer | null = null;
    private table: GpuBuffer | null = null;
    private allocated = 0;
    private needsReset = true;
    private touchTablePipeline: ComputePipeline | null = null;
    private touchPipeline: ComputePipeline | null = null;
    private readonly photonPipelines = new Map<string, ComputePipeline>();
    private resolvePipeline: ComputePipeline | null = null;
    private readonly classes = new Map<number, { version: number; cls: Cls }>();
    private casterBoxes: CausticBox[] = [];
    private casterStamp = Number.NaN;
    private builtStamp = "";
    private lightWords = new Uint32Array(0);
    private casterReference = false;
    private settings = "";
    private revision = 0;
    private sequence = 0;
    private emitterData = new Float32Array(MAX_EMITTERS * EMITTER_FLOATS);
    private emitterCount = 0;
    private localEmitters = false;
    private lastPhotons = 0;
    private ran = false;
    private referenceMode = false;
    private lostCheck = 0;
    private warnedFull = false;

    /** @internal Monotonic change counter for the active photon estimator, not for individual dispatches. */
    get settingsRevision(): number { return this.revision; }

    /** @internal No active photon estimator this frame. Keep the allocations, never the previous statistics. */
    idle(): void {
        this.ran = false;
        this.lastPhotons = this.emitterCount = 0;
        this.casterBoxes.length = 0;
        this.casterStamp = Number.NaN;
        this.builtStamp = "";
        this.reset();
    }

    private configure(reference: boolean): void {
        const photons = reference ? this.referencePhotons : this.photons;
        const capacity = reference ? this.referenceCapacity : this.capacity;
        const cell = reference ? this.referenceCellSize : this.cellSize;
        integer(reference ? "referencePhotons" : "photons", photons, 1, ROW * 65535);
        integer(reference ? "referenceCapacity" : "capacity", capacity, 1024, 1 << 26);
        integer("maxSteps", this.maxSteps, 1, 32);
        distance(reference ? "referenceCellSize" : "cellSize", cell);
        if (reference) integer("referenceBurst", this.referenceBurst, 1, Math.min(0xffffffff, Math.floor(Number.MAX_SAFE_INTEGER / photons)));
        else {
            distance("lodDistance", this.lodDistance);
            integer("history", this.history, 1, 0xffffffff);
            integer("staleFrames", this.staleFrames, 0, 0xffffffff);
        }
        const key = reference ? `ref/${photons}/${capacity}/${cell}/${this.maxSteps}/${this.referenceBurst}`
            : `live/${photons}/${capacity}/${cell}/${this.maxSteps}/${this.lodDistance}/${this.history}/${this.staleFrames}`;
        if (key !== this.settings) {
            this.revision++;
            this.settings = key;
            this.reset();
        }
    }

    /** Casters, emitters, photons launched last frame. */
    get stats(): CausticStats {
        return { casters: this.casterBoxes.length, emitters: this.emitterCount, photons: this.lastPhotons, active: this.ran };
    }

    /** @internal Whether the active caustic map receives photons from point or spot lights. */
    get hasLocalEmitters(): boolean { return this.emitterCount > 0 && this.localEmitters; }

    /** True when the scene has at least one caster (valid after `update`). */
    get hasCasters(): boolean { return this.casterBoxes.length > 0; }

    private classify(material: Material): Cls {
        let e = this.classes.get(material.id);
        if (!e || e.version !== material.version) {
            e = { version: material.version, cls: isCausticCaster(material) ? 1 : 0 };
            this.classes.set(material.id, e);
        }
        return e.cls;
    }

    /**
     * @internal Finds the casters among the drawn meshes (when `sceneStamp` changed) and builds the photon emitters from them and the lights. Returns true when there are
     * emitters, i.e. when the map has something to do.
     */
    update(meshes: readonly Mesh[], sceneStamp: number, scene: () => CausticScene, solarStamp: () => string, lights: Uint32Array, reference = false): boolean {
        this.ran = false;
        this.lastPhotons = 0;
        if (sceneStamp !== this.casterStamp || reference !== this.casterReference) {
            this.casterReference = reference;
            this.casterStamp = sceneStamp;
            this.builtStamp = "";
            const boxes: CausticBox[] = [];
            for (const mesh of meshes) {
                if (!mesh.material.visible || (!mesh.traced && !reference) || !this.classify(mesh.material)) continue;
                const geometry = mesh.geometry;
                const local = geometry.boundingBox ?? geometry.computeBoundingBox();
                if (mesh instanceof InstancedMesh) {
                    if (mesh.count > 64) {
                        // Too many to list: one box around all of them.
                        const box: CausticBox = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
                        for (let i = 0; i < mesh.count; i++) growByInstance(box, local, mesh.matrixWorld.elements, mesh.instanceMatrix, i);
                        boxes.push(box);
                    } else {
                        for (let i = 0; i < mesh.count; i++) {
                            const box: CausticBox = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
                            growByInstance(box, local, mesh.matrixWorld.elements, mesh.instanceMatrix, i);
                            boxes.push(box);
                        }
                    }
                } else {
                    const w = mesh.getWorldBounds();
                    boxes.push({ min: [w.min.x, w.min.y, w.min.z], max: [w.max.x, w.max.y, w.max.z] });
                }
            }
            this.casterBoxes = boxes;
        }
        if (this.casterBoxes.length === 0) { this.emitterCount = 0; return false; }
        const key = `${this.casterStamp}:${solarStamp()}`;
        let dirty = key !== this.builtStamp || lights.length !== this.lightWords.length;
        for (let i = 0; !dirty && i < lights.length; i++) dirty = lights[i] !== this.lightWords[i];
        if (dirty) {
            if (lights.length !== this.lightWords.length) this.lightWords = new Uint32Array(lights.length);
            this.lightWords.set(lights);
            this.buildEmitters(scene());
            this.builtStamp = key;
            this.reset();
        }
        if (this.emitterCount > 0) this.configure(reference);
        return this.emitterCount > 0;
    }

    private buildEmitters(scene: CausticScene): void {
        const out = this.emitterData;
        out.fill(0);
        type Pending = { origin: number[]; axisU: number[]; axisV: number[]; measure: number; weight: number; light: number; local: boolean; group: number };
        const pending: Pending[] = [];
        const groups: { start: number; count: number }[] = [];
        const boxes = this.casterBoxes;
        const lum = (c: readonly number[]): number => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
        for (const sun of [scene.sun, scene.atmosphereSun]) {
            if (!sun || lum(sun.color) <= 0) continue;
            const d = sun.toSun;
            // Emission plane: beyond every instance, seen from the sun.
            let far = -Infinity;
            const s = scene.spheres;
            for (let i = 0; i < s.count; i++) {
                const o = i * s.stride + s.offset;
                const r = s.store[o + 3]!;
                if (r > 250) continue;
                far = Math.max(far, s.store[o]! * d[0] + s.store[o + 1]! * d[1] + s.store[o + 2]! * d[2] + r);
            }
            for (const b of boxes) for (let k = 0; k < 8; k++) far = Math.max(far, (k & 1 ? b.max[0] : b.min[0]) * d[0] + (k & 2 ? b.max[1] : b.min[1]) * d[1] + (k & 4 ? b.max[2] : b.min[2]) * d[2]);
            const plane = far + 1;
            const [t, bt] = basis(d);
            const spread = Math.tan(sun.atmosphereRadius ?? sun.angularRadius ?? 0);
            const rects = boxes.map((b) => {
                const rect = projectBox(b, t, bt);
                const near = b.min.reduce((sum, v, i) => sum + Math.min(v * d[i]!, b.max[i]! * d[i]!), 0);
                const pad = (plane - near) * spread;
                return { ...rect, hu: rect.hu + pad, hv: rect.hv + pad };
            }).sort((p, q) => (q.hu * q.hv) - (p.hu * p.hv));
            let list = rects;
            if (rects.length > MAX_SUN_CASTERS) {
                // The smallest ones share one rectangle.
                const rest = rects.slice(MAX_SUN_CASTERS - 1);
                const u = rest.reduce((a, r) => ({ minT: Math.min(a.minT, r.cT - r.hu), maxT: Math.max(a.maxT, r.cT + r.hu), minB: Math.min(a.minB, r.cB - r.hv), maxB: Math.max(a.maxB, r.cB + r.hv) }),
                    { minT: Infinity, maxT: -Infinity, minB: Infinity, maxB: -Infinity });
                list = [...rects.slice(0, MAX_SUN_CASTERS - 1), { cT: (u.minT + u.maxT) / 2, cB: (u.minB + u.maxB) / 2, hu: (u.maxT - u.minT) / 2, hv: (u.maxB - u.minB) / 2 }];
            }
            const groupIndex = groups.length;
            groups.push({ start: pending.length, count: list.length });
            for (const r of list) {
                const hu = r.hu * 1.02 + 1e-3, hv = r.hv * 1.02 + 1e-3;
                const centre = [t[0]! * r.cT + bt[0]! * r.cB + d[0] * plane, t[1]! * r.cT + bt[1]! * r.cB + d[1] * plane, t[2]! * r.cT + bt[2]! * r.cB + d[2] * plane];
                const area = 4 * hu * hv;
                pending.push({ origin: centre, axisU: [t[0]! * hu, t[1]! * hu, t[2]! * hu], axisV: [bt[0]! * hv, bt[1]! * hv, bt[2]! * hv], measure: area, weight: lum(sun.color) * area,
                    light: sun.atmosphereRadius === undefined ? 0 : 1, local: false, group: groupIndex });
            }
        }
        // Point and spot lights: the strongest ones that have a caster in reach.
        const ranked = scene.lights.map((l) => {
            let nearest = Infinity;
            for (const b of boxes) nearest = Math.min(nearest, distanceToBox(l.position, b));
            return { l, score: lum(l.color) / Math.max(nearest * nearest, 0.25) };
        }).filter((x) => x.score > 0 && lum(x.l.color) > 0).sort((a, b) => b.score - a.score).slice(0, MAX_LIGHTS);
        for (const { l } of ranked) {
            const near = boxes.map((b) => {
                const c = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
                const r = 0.5 * Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
                return { c, r, d: Math.hypot(c[0]! - l.position[0], c[1]! - l.position[1], c[2]! - l.position[2]) };
            }).sort((a, b) => a.d - b.d).slice(0, CASTERS_PER_LIGHT);
            const groupIndex = groups.length;
            const start = pending.length;
            for (const n of near) {
                if (n.d <= n.r * 1.01 || (l.range > 0 && n.d - n.r > l.range)) continue;
                const sinA = n.r / n.d, cosHalf = Math.sqrt(Math.max(0, 1 - sinA * sinA));
                const axis = [(n.c[0]! - l.position[0]) / n.d, (n.c[1]! - l.position[1]) / n.d, (n.c[2]! - l.position[2]) / n.d];
                let spotAtAxis = 1;
                if (l.spot) {
                    const cosAxis = axis[0]! * l.direction[0] + axis[1]! * l.direction[1] + axis[2]! * l.direction[2];
                    const angle = Math.acos(Math.min(1, Math.max(-1, cosAxis))) - Math.asin(Math.min(1, sinA));
                    if (angle > Math.acos(Math.min(1, Math.max(-1, l.cosOuter)))) continue;   // the cone of the caster lies outside the spot cone
                    const x = Math.min(1, Math.max(0, (cosAxis - l.cosOuter) / Math.max(l.cosInner - l.cosOuter, 1e-4)));
                    spotAtAxis = Math.max(0.1, x * x * (3 - 2 * x));
                }
                const solid = 2 * Math.PI * (1 - cosHalf);
                pending.push({ origin: [...l.position], axisU: [0, 0, 0], axisV: [axis[0]!, axis[1]!, axis[2]!, cosHalf], measure: solid, weight: lum(l.color) * solid * spotAtAxis, light: l.index, local: true, group: groupIndex });
            }
            if (pending.length > start) groups.push({ start, count: pending.length - start });
        }
        if (pending.length > MAX_EMITTERS) pending.length = MAX_EMITTERS;   // the sun first; the weakest lights go
        const total = pending.reduce((a, e) => a + e.weight, 0);
        this.emitterCount = total > 0 ? pending.length : 0;
        this.localEmitters = pending.some((emitter) => emitter.local);
        let cumulative = 0;
        pending.forEach((e, i) => {
            const o = i * EMITTER_FLOATS;
            const p = e.weight / total;
            cumulative += p;
            out.set([e.origin[0]!, e.origin[1]!, e.origin[2]!, e.local ? 1 : 0], o);
            out.set([e.axisU[0]!, e.axisU[1]!, e.axisU[2]!, i === pending.length - 1 ? 1 : cumulative], o + 4);
            out.set([e.axisV[0]!, e.axisV[1]!, e.axisV[2]!, e.axisV[3] ?? 0], o + 8);
            out.set([e.measure, p, e.light, 0], o + 12);
            const g = groups[e.group]!;
            out.set([g.start, Math.min(g.count, pending.length - g.start), 0, 0], o + 16);
        });
    }

    /** @internal Heap index of the table the shaders find the map through (EnvData.caustic). */
    get tableIndex(): number {
        this.table ??= createBuffer({ size: 32, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova caustic table" });
        return this.table.srvIndex;
    }

    private ensure(): void {
        const want = 2 ** Math.ceil(Math.log2(this.referenceMode ? this.referenceCapacity : this.capacity));
        if (this.keys && this.allocated === want) return;
        for (const b of [this.keys, this.accum, this.data, this.age, this.mask]) b?.dispose();
        const make = (stride: number, perEntry: number, name: string): GpuBuffer =>
            createBuffer({ size: want * perEntry, stride, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
        this.keys = make(4, 4, "nova caustic keys");
        this.accum = createBuffer({ size: want * 32 + 8, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc | BufferUsage.CopyDst, name: "nova caustic accumulator" });   // + the lost photon counters
        this.data = make(16, 16, "nova caustic irradiance");
        this.age = make(8, 8, "nova caustic age");
        this.mask = createBuffer({ size: MASK_SIZE * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova caustic block mask" });
        this.allocated = want;
        this.warnedFull = false;
        this.needsReset = true;
    }

    /** @internal Every frame the table is referenced: publishes the map (capacity 0 while it is not running, so a lookup answers "nothing") and fences the buffers. */
    prepare(live: boolean, reference = false): void {
        this.referenceMode = reference;
        this.tableIndex;
        this.touchTablePipeline ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova caustic table touch" });
        const t = new Uint32Array(8);
        const f = new Float32Array(t.buffer);
        if (live) {
            this.ensure();
            t[0] = this.keys!.uavIndex; t[1] = this.accum!.uavIndex; t[2] = this.data!.uavIndex;
            t[3] = this.allocated;
            t[6] = this.mask!.uavIndex; t[7] = MASK_SIZE;
        }
        f[4] = reference ? this.referenceCellSize : this.cellSize; f[5] = reference ? 16 : this.lodDistance;
        this.table!.write(t);
        this.touchTablePipeline.dispatch({ buffer: this.table! }, [1]);
        if (live) {
            this.touchPipeline ??= createComputePipeline({ file: "nova/caustic_touch.slang", entry: "main", name: "nova caustic touch" });
            this.touchPipeline.dispatch({ keys: this.keys!.uav, data: this.data!.uav }, [1]);
        }
        this.ran = false;
        this.lastPhotons = 0;
    }

    /** @internal Clears the map at the next frame. */
    reset(): void { this.needsReset = true; }

    /** @internal One frame: photons, then the merge with the history. `inputs` are the scene buffers of the other ray passes. */
    run(inputs: Record<string, unknown>, frameCounter: number, fog: ReferenceFogInputs | null = null, atmosphereData?: GpuBuffer, rayDefines: readonly string[] = []): void {
        if (this.emitterCount === 0) return;
        this.ensure();
        const defines = [...BUILTIN_MATERIAL_DEFINES, ...rayDefines, ...(this.referenceMode ? ["NOVA_REFERENCE_CAUSTICS"] : [])];
        if (fog) {
            defines.push("NOVA_REFERENCE_FOG");
            if (fog.height) defines.push("NOVA_REFERENCE_HEIGHT_FOG");
            if (fog.gridded) defines.push("NOVA_FOG_GRID");
        }
        if (atmosphereData) defines.push("NOVA_REFERENCE_ATMOSPHERE");
        const variant = defines.join("+");
        let photonPipeline = this.photonPipelines.get(variant);
        if (!photonPipeline) {
            photonPipeline = createComputePipeline({ file: "nova/caustic_photons.slang", entry: "main", name: "nova caustic photons", defines });
            this.photonPipelines.set(variant, photonPipeline);
        }
        this.resolvePipeline ??= createComputePipeline({ file: "nova/caustic_resolve.slang", entry: "main", name: "nova caustic resolve" });
        this.emitterBuffer ??= createBuffer({ size: MAX_EMITTERS * EMITTER_FLOATS * 4, stride: EMITTER_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova caustic emitters" });
        this.emitterBuffer.write(this.emitterData.subarray(0, this.emitterCount * EMITTER_FLOATS));
        const resolveParams = { keys: this.keys!.uav, accum: this.accum!.uav, data: this.data!.uav, age: this.age!.uav, mask: this.mask!.uav, maskSize: MASK_SIZE, capacity: this.allocated, frameCounter, history: this.referenceMode ? 1e9 : this.history, stale: this.referenceMode ? 1e9 : this.staleFrames };
        const cells = dispatchSize(this.allocated);
        let rounds = 1;
        if (this.needsReset) {
            this.resolvePipeline.dispatchThreads({ ...resolveParams, reset: 1 }, cells);
            this.needsReset = false;
            this.sequence = (frameCounter * 64) >>> 0;
            if (this.referenceMode) rounds = this.referenceBurst;
        }
        const photons = this.referenceMode ? this.referencePhotons : this.photons;
        const threads = dispatchSize(photons);
        for (let r = 0; r < rounds; r++) {
            photonPipeline.dispatchThreads({
                ...inputs, ...(fog ? { fogData: fog.data } : {}), ...(atmosphereData ? { atmosphereData } : {}),
                emitters: this.emitterBuffer, cKeys: this.keys!.uav, cAccum: this.accum!.uav, capacity: this.allocated,
                cell: this.referenceMode ? this.referenceCellSize : this.cellSize, lod: this.referenceMode ? 16 : this.lodDistance,
                emitterCount: this.emitterCount, photons, frameCounter: this.sequence, maxSteps: this.maxSteps,
            }, threads);
            // Bursts may be larger than 64. Continue after their last seed, not inside the preceding frame's burst.
            this.sequence = (this.sequence + 1) >>> 0;
            this.resolvePipeline.dispatchThreads({ ...resolveParams, reset: 0 }, cells);
        }
        this.touchPipeline!.dispatch({ keys: this.keys!.uav, data: this.data!.uav }, [1]);
        // A full table drops photons silently otherwise: every 60 frames the count of the last frame comes back and, when more than 1% were lost, is reported once.
        if (!this.warnedFull && ++this.lostCheck >= 60) {
            this.lostCheck = 0;
            const sent = photons * rounds;
            void this.accum!.read(this.allocated * 32 + 4, 4).then((raw) => {
                const lost = new Uint32Array(raw)[0]!;
                if (!this.warnedFull && lost > 0.01 * sent) {
                    this.warnedFull = true;
                    console.error(`caustics: the photon map is full (${lost} of ${sent} photons found no free voxel last frame); the caustics are too dim where the table overflowed. Raise renderer.caustics.capacity (now ${this.allocated}) or the cell size.`);
                }
            }).catch(() => {});
        }
        this.ran = true;
        this.lastPhotons = photons * rounds;
    }

    dispose(): void {
        for (const b of [this.keys, this.accum, this.data, this.age, this.mask, this.emitterBuffer, this.table]) b?.dispose();
        this.keys = this.accum = this.data = this.age = this.mask = this.emitterBuffer = this.table = null;
        for (const pl of this.photonPipelines.values()) pl.dispose();
        this.photonPipelines.clear();
        for (const pl of [this.resolvePipeline, this.touchPipeline, this.touchTablePipeline]) pl?.dispose();
        this.resolvePipeline = this.touchPipeline = this.touchTablePipeline = null;
        this.allocated = 0;
        this.needsReset = true;
        this.idle();
        this.classes.clear();
        this.lightWords = new Uint32Array(0);
    }
}

// ---- geometry helpers ---------------------------------------------------------------------------------------------------------

function basis(n: readonly number[]): [number[], number[]] {
    const s = n[2]! >= 0 ? 1 : -1;
    const a = -1 / (s + n[2]!);
    const c = n[0]! * n[1]! * a;
    return [[1 + s * n[0]! * n[0]! * a, s * c, -s * n[0]!], [c, s + n[1]! * n[1]! * a, -n[1]!]];
}

function projectBox(b: CausticBox, t: number[], bt: number[]): { cT: number; cB: number; hu: number; hv: number } {
    let minT = Infinity, maxT = -Infinity, minB = Infinity, maxB = -Infinity;
    for (let k = 0; k < 8; k++) {
        const x = k & 1 ? b.max[0] : b.min[0], y = k & 2 ? b.max[1] : b.min[1], z = k & 4 ? b.max[2] : b.min[2];
        const pt = x * t[0]! + y * t[1]! + z * t[2]!, pb = x * bt[0]! + y * bt[1]! + z * bt[2]!;
        minT = Math.min(minT, pt); maxT = Math.max(maxT, pt); minB = Math.min(minB, pb); maxB = Math.max(maxB, pb);
    }
    return { cT: (minT + maxT) / 2, cB: (minB + maxB) / 2, hu: (maxT - minT) / 2, hv: (maxB - minB) / 2 };
}

function distanceToBox(p: readonly number[], b: CausticBox): number {
    const dx = Math.max(b.min[0] - p[0]!, 0, p[0]! - b.max[0]), dy = Math.max(b.min[1] - p[1]!, 0, p[1]! - b.max[1]), dz = Math.max(b.min[2] - p[2]!, 0, p[2]! - b.max[2]);
    return Math.hypot(dx, dy, dz);
}

/** Grows `box` by the local box `local` of instance `i` (matrix `instanceMatrix[i]`, under the mesh's world matrix `parent`, column-major). */
function growByInstance(box: CausticBox, local: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }, parent: ArrayLike<number>, instances: Float32Array, i: number): void {
    const m = new Float64Array(16);
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
            let s = 0;
            for (let k = 0; k < 4; k++) s += parent[k * 4 + r]! * instances[i * 16 + c * 4 + k]!;
            m[c * 4 + r] = s;
        }
    }
    for (let k = 0; k < 8; k++) {
        const x = k & 1 ? local.max.x : local.min.x, y = k & 2 ? local.max.y : local.min.y, z = k & 4 ? local.max.z : local.min.z;
        const wx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, wy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, wz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
        box.min[0] = Math.min(box.min[0], wx); box.min[1] = Math.min(box.min[1], wy); box.min[2] = Math.min(box.min[2], wz);
        box.max[0] = Math.max(box.max[0], wx); box.max[1] = Math.max(box.max[1], wy); box.max[2] = Math.max(box.max[2], wz);
    }
}
