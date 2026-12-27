import { type DepthDraws, INSTANCE_FLOATS, MATERIAL_FLOATS } from "./gpuscene";
import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// Cascaded shadow maps for the sun (a DirectionalLight with castShadow = true). The cascades split the camera frustum, each is
// fitted with a stable bounding sphere and snapped to whole shadow texels so edges do not shimmer when the camera moves.
// GPU layout of ShadowData: shaders/nova/shadowdata.slang.
import {
    BufferUsage, GpuBuffer, GpuSampler, GpuTexture, GraphicsPipeline, TextureUsage, createBuffer, createGraphicsPipeline, createSampler, createTexture,
} from "../gpu";
import { Vector3 } from "../math";
import type { PerspectiveCamera } from "../scene/camera";
import type { DirectionalLight } from "../scene/light";
import { NovaError } from "../errors";

/** One directional shadow projection in world units, ready to upload or inspect on the CPU. */
export interface ShadowCascade {
    /** Positive camera depths along the forward axis, in meters. */
    near: number;
    far: number;
    /** Start blending to the next map at this depth in meters. Equals far when disabled. */
    blendStart: number;
    /** Square depth target side in texels. */
    size: number;
    /** Column-major orthographic projection from world space. Clip XY spans [-1,1], standard depth spans [0,1]. */
    clipFromWorld: Float32Array;
    /** Six inward world planes as nx,ny,nz,d. Inside when dot(n, point) + d >= 0. */
    planes: Float32Array;
    /** Meters per texel and total projected depth in meters, including overlapping upstream casters. */
    texelWorld: number;
    depthRange: number;
}

/** 阴影精度与覆盖范围。Fit directional shadow maps without a Renderer, scene or GPU allocation. Supply an updated rigid camera
 * transform (column-major, looking down local -Z), vertical fov in degrees, aspect and near in meters.
 * `direction` is the world direction light travels. `splits` gives increasing far depths in meters, one per map.
 * `size` is the square map resolution in texels. Optional `casters` are world bounding spheres (x,y,z,radius)
 * including off-camera geometry. Without bounds only the receiver volume is guaranteed. Cost is linear in
 * maps times spheres. `transition` reserves the last fraction [0,1] of each non-final interval for a
 * smooth blend. The smallest rotation-invariant sphere covers the slice including its overlap, plus room for
 * texel snapping. `rotation` turns the right axis toward up in radians before snapping.
 * Default 0 aligns the grid with projected world Y (X near the poles) for precise aligned edges.
 * Pass `sun.shadow.rotation` to match {@link DirectionalLight} (π/8). Rotation changes which thin edges alias,
 * with no extra texture or draw. Keep it constant across frames to preserve snapping.
 * Features narrower than texelWorld can miss the depth raster. Pass results to {@link DirectionalShadowMaps}
 * or use the matrices and planes directly. NV-RENDER-0001 reports invalid geometry or projections.
 *
 * @example
 * camera.updateMatrixWorld();
 * const maps = fitShadowCascades(camera, sun.getLightDirection(), [12, 80, 640], 2048, bounds);
 * const projection = maps[0]!.clipFromWorld; // bind to the project's depth shader
 */
export function fitShadowCascades(camera: { matrixWorld: { elements: ArrayLike<number> }; fov: number; aspect: number; near: number },
                                  direction: { x: number; y: number; z: number }, splits: ArrayLike<number>, size: number,
                                  casters: Float32Array | Float64Array = new Float32Array(), transition = 0, rotation = 0): ShadowCascade[] {
    const fail = (message: string): never => { throw new NovaError("NV-RENDER-0001", "fitShadowCascades: " + message); };
    if (!(transition >= 0 && transition <= 1 && Number.isFinite(transition))) return fail("transition must be in [0,1]");
    const e = camera.matrixWorld.elements;
    if (e.length !== 16 || !Array.from(e).every(Number.isFinite) || !(camera.fov > 0 && camera.fov < 180) ||
        !(camera.aspect > 0 && Number.isFinite(camera.aspect)) || !(camera.near > 0 && Number.isFinite(camera.near))) {
        return fail("expected a finite camera transform, fov between 0 and 180 degrees, positive aspect and near");
    }
    if (!Number.isSafeInteger(size) || size < 2 || !Number.isSafeInteger(splits.length) || splits.length < 1)
        return fail("expected at least one split and a square resolution of at least 2 texels");
    const dir = new Vector3(direction.x, direction.y, direction.z);
    if (!(dir.lengthSq() > 0 && Number.isFinite(dir.lengthSq()))) return fail("light travel direction must be finite and nonzero");
    dir.normalize();
    const right = new Vector3().crossVectors(dir, Math.abs(dir.y) > 0.99 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).normalize();
    if (!Number.isFinite(rotation)) return fail("rotation must be finite radians");
    const up = new Vector3().crossVectors(right, dir);
    if (rotation !== 0) {
        right.multiplyScalar(Math.cos(rotation)).addScaledVector(up, Math.sin(rotation));
        up.crossVectors(right, dir);
    }
    const forward = new Vector3(-e[8], -e[9], -e[10]);
    if (Math.abs(forward.lengthSq() - 1) > 1e-5) return fail("camera needs a unit forward axis");
    const position = new Vector3(e[12], e[13], e[14]);
    const tanV = Math.tan(camera.fov * Math.PI / 360), tanH = tanV * camera.aspect;
    const diagonal2 = tanH * tanH + tanV * tanV;
    if (casters.length % 4) return fail("caster bounds need x,y,z,radius per sphere");
    const result: ShadowCascade[] = [];
    let near = camera.near;
    for (let c = 0; c < splits.length; ++c) {
        const far = splits[c]!;
        if (!(Number.isFinite(far) && far > near)) return fail(`split ${c} must be finite and beyond ${near} m`);
        const blendStart = c + 1 < splits.length ? far - (far - near) * transition : far;
        const fitNear = c ? result[c - 1].blendStart : near;
        // Minimize the larger of the two squared corner distances (d-z)^2 + z^2 * diagonal2.
        // They coincide at the axial center below unless the far face alone bounds the slice.
        const axial = Math.min(far, (fitNear + far) * 0.5 * (1 + diagonal2));
        const center = position.clone().addScaledVector(forward, axial);
        // Keep the extent rotation-invariant and reserve half a shadow texel per axis for snapping.
        const radius = Math.hypot(far - axial, far * tanV, far * tanH) * size / (size - 1);
        const texelWorld = 2 * radius / size;
        // Canonicalize -0 so subtexel camera motion keeps bitwise-identical matrices across the origin.
        const snap = (axis: Vector3) => (Math.round(center.dot(axis) / texelWorld) + 0) * texelWorld;
        const cx = snap(right), cy = snap(up), cz = center.dot(dir);
        let minZ = cz - radius;
        const maxZ = cz + radius;
        for (let k = 0; k < casters.length; k += 4) {
            const x = casters[k]!, y = casters[k + 1]!, z = casters[k + 2]!, r = casters[k + 3]!;
            if (!c && !(r >= 0 && Number.isFinite(r) && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)))
                return fail(`caster ${k / 4} needs finite xyz and a finite nonnegative radius`);
            if (Math.abs(x * right.x + y * right.y + z * right.z - cx) > radius + r ||
                Math.abs(x * up.x + y * up.y + z * up.z - cy) > radius + r) continue;
            minZ = Math.min(minZ, x * dir.x + y * dir.y + z * dir.z - r);
        }
        const depthRange = maxZ - minZ;
        const clipFromWorld = new Float32Array([
            right.x / radius, up.x / radius, dir.x / depthRange, 0,
            right.y / radius, up.y / radius, dir.y / depthRange, 0,
            right.z / radius, up.z / radius, dir.z / depthRange, 0,
            -cx / radius, -cy / radius, -minZ / depthRange, 1,
        ]);
        const planes = new Float32Array([
            right.x, right.y, right.z, radius - cx, -right.x, -right.y, -right.z, radius + cx,
            up.x, up.y, up.z, radius - cy, -up.x, -up.y, -up.z, radius + cy,
            dir.x, dir.y, dir.z, -minZ, -dir.x, -dir.y, -dir.z, maxZ,
        ]);
        if (!clipFromWorld.every(Number.isFinite) || !planes.every(Number.isFinite) ||
            !Number.isFinite(Math.fround(depthRange)) || !(Math.fround(texelWorld) > 0 && depthRange > 0))
            return fail(`split ${c} exceeds float32 projection range`);
        if (!(Math.fround(far) > Math.fround(near)) || !Number.isFinite(Math.fround(far)))
            return fail(`split ${c} collapses at float32 depth precision`);
        result.push({ near, far, blendStart, size, clipFromWorld, planes, depthRange, texelWorld });
        near = far;
    }
    return result;
}

/**
 * Number of shadow cascades of the sun.
 *
 * @example
 * const planes = new Float32Array(CASCADES * 6 * 4);
 * for (let c = 0; c < CASCADES; c++) shadows.planes(c, planes, c * 24);
 */
export const CASCADES = 4;
// One structured record per cascade, shared with nova.shadowdata. A disabled table has one zero record.
/** @internal */
export const SHADOW_DATA_FLOATS = 29;

/** Per-map draw inputs. Pass clipFromWorld as a float4x4 to the project's depth shader. */
export interface ShadowPass extends ShadowCascade {
    /** Standard Z. Clear to 1 once per pass and draw with depthCompare less. */
    depth: GpuTexture;
}

/** Optional receiver parameters and project resources for {@link DirectionalShadowMaps.update}. */
export interface ShadowMapOptions {
    /** Borrow one distinct sampled depth32float texture per cascade. Ownership stays with the project. */
    maps?: readonly GpuTexture[];
    /** Normal and light-direction offsets in texels. Both default to zero. */
    normalBias?: number;
    bias?: number;
    /** Zero selects fixed PCF. Positive values scale the PCSS light radius. */
    softness?: number;
    /** PCSS upper limit in texels, at least 1.5, default 12. */
    maxPenumbra?: number;
    /** Screen-space contact tracing distances in meters for Renderer. sunShadow only samples maps. */
    contactLength?: number;
    contactThickness?: number;
}

/** 自绘阴影。GPU depth targets and sampler table for {@link fitShadowCascades}. No scene, pipeline or automatic draws.
 * Use {@link GpuGeometryCache} or project buffers. Draw each returned pass before sampling. In Slang `import nova.shadowdata`, bind dataBuffer to
 * `DescriptorHandle<StructuredBuffer<ShadowData>> shadow` and call
 * `sunShadow(p.shadow, worldPosition, unitNormal, forwardDepthMeters, pixelXY, frame, lightRadiusRadians)`.
 * Returns visibility [0,1], with 1 beyond the last split. sunShadowLite omits the radius and uses four gathers
 * (16 comparisons). Fixed PCF and penumbrae up to 1.8 texels integrate a separable approximation of a disk.
 * Wider PCSS uses 20 bilinear comparisons, blended with the compact filter through 2.25 texels. Blocker search
 * takes up to 16 depth loads. Overlaps sample both cascades. The pattern stays fixed in light space. Use
 * `shadowMapVisibility` with a unit rotation vector to choose a different orientation per map.
 * Supply the geometric normal for per-texel receiver plane depth. A zero normal disables slope correction.
 * Dispose releases the table, sampler and owned maps. Reacquire passes and dataBuffer after update. NV-RENDER-0001
 * reports invalid maps or splits. A project can replace the depth shader, sampling, or both.
 *
 * @effect 从平行光方向绘制遮挡深度，供项目判断表面是否落入阴影。Render light-space depths for testing which surfaces are in shadow.
 * @example
 * const shadows = new DirectionalShadowMaps();
 * const passes = shadows.update(fitShadowCascades(camera, direction, [20, 180], 1024, bounds, 0.1));
 * for (const { depth, clipFromWorld } of passes)
 *     caster.draw({ vertices, clipFromWorld }, { targets: [], depth, clearDepth: 1, vertexCount });
 * receiver.dispatchThreads({ shadow: shadows.dataBuffer, output: result.uav }, [width, height]);
 * shadows.dispose();
 */
export class DirectionalShadowMaps {
    private owned: GpuTexture[] = [];
    private sampler?: GpuSampler;
    private buffer?: GpuBuffer;
    private words = new Float32Array(0);
    private dead = false;

    /** Bind only on the receiving pass. Includes sampled depth dependencies for barriers and tracing. */
    get dataBuffer(): GpuBuffer {
        if (this.dead || !this.buffer) throw new NovaError("NV-RENDER-0001", "DirectionalShadowMaps needs update() before sampling and cannot be reused after dispose()");
        return this.buffer;
    }

    /** Last successfully uploaded float32 receiver settings, null without active maps. Offsets and
     * maxPenumbra are in texels, contact distances in meters. A project shader may ignore these inputs. */
    get receiverSettings() {
        if (this.dead || !this.buffer?.sampledTextures.length) return null;
        const w = this.words;
        return Object.freeze({ normalBias: w[22]!, bias: w[23]!, softness: w[24]!, maxPenumbra: w[25]!,
            contactLength: w[26]!, contactThickness: w[27]! });
    }

    /** Logical depth32float bytes owned here, including idle maps. Excludes borrowed targets and driver padding. */
    get ownedDepthBytes(): number {
        return this.owned.reduce((bytes, t) => t.disposed ? bytes : bytes + t.width * t.height * 4, 0);
    }

    /** Reuse same-sized maps. Empty input disables sampling immediately and releases owned maps on the
     * second consecutive empty update. Borrowed maps stay with the caller. Split order follows the input. */
    update(fits: readonly ShadowCascade[], options: ShadowMapOptions = {}): readonly ShadowPass[] {
        const fail = (msg: string): never => { throw new NovaError("NV-RENDER-0001", "DirectionalShadowMaps: " + msg); };
        if (this.dead) return fail("already disposed");
        const { maps, normalBias = 0, bias = 0, softness = 0, maxPenumbra = 12, contactLength = 0, contactThickness = 0 } = options;
        if (![normalBias, bias, softness, maxPenumbra, contactLength, contactThickness].every(v => Number.isFinite(Math.fround(v))) ||
            softness < 0 || maxPenumbra < 1.5 || contactLength < 0 || contactThickness < 0) return fail("invalid bias, contact or filter values");
        if (maps && (maps.length !== fits.length || new Set(maps).size !== maps.length))
            return fail("supply one distinct borrowed map per cascade");
        const usage = TextureUsage.Sampled | TextureUsage.DepthStencil;
        fits.forEach((fit, i) => {
            if (!Number.isInteger(fit.size) || fit.size < 2 || !(fit.far > fit.near && fit.near > 0) ||
                (i && fit.near !== fits[i - 1].far) || !(fit.blendStart >= fit.near && fit.blendStart <= fit.far) ||
                !(fit.depthRange > 0 && fit.texelWorld > 0) || fit.clipFromWorld.length !== 16 ||
                !fit.clipFromWorld.every(Number.isFinite) || ![fit.far, fit.texelWorld, fit.depthRange].every(v => Number.isFinite(Math.fround(v))))
                fail(`invalid cascade ${i}, use fitShadowCascades in split order`);
            if (maps) {
                const t = maps[i];
                if (!t || t.disposed || t.width !== fit.size || t.height !== fit.size || t.format !== "depth32float" ||
                    t.arrayLayers !== 1 || t.depth !== 1 || (t.usage & usage) !== usage || this.owned.includes(t))
                    fail(`map ${i} must be an external live ${fit.size}x${fit.size} depth32float with Sampled | DepthStencil`);
            }
        });
        const length = Math.max(1, fits.length) * SHADOW_DATA_FLOATS;
        const wasEmpty = this.buffer?.sampledTextures.length === 0;
        const replace = this.words.length !== length;
        const words = replace ? new Float32Array(length) : this.words;
        const bits = new Uint32Array(words.buffer);
        const created: GpuTexture[] = [];
        let buffer = replace ? undefined : this.buffer;
        let sampler = this.sampler;
        let passes: ShadowPass[];
        try {
            if (replace) buffer = createBuffer({ size: words.byteLength, stride: SHADOW_DATA_FLOATS * 4,
                usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova shadow data" });
            if (!fits.length) words.fill(0);
            else sampler ??= createSampler({ filter: "nearest", address: "clamp", name: "nova shadow gather" });
            passes = fits.map((fit, i) => {
                let depth = maps ? maps[i] : this.owned[i];
                if (!depth || depth.width !== fit.size || depth.disposed) {
                    depth = createTexture({ width: fit.size, height: fit.size, format: "depth32float", usage, name: `nova shadow cascade ${i}` });
                    created.push(depth);
                }
                const o = i * SHADOW_DATA_FLOATS;
                words.set(fit.clipFromWorld, o);
                words.set([fit.far, fit.texelWorld, fit.depthRange, fit.blendStart], o + 16);
                bits[o + 20] = depth.srvIndex;
                bits[o + 21] = fits.length;
                words.set([normalBias, bias, softness, maxPenumbra, contactLength, contactThickness], o + 22);
                bits[o + 28] = sampler!.index;
                return { ...fit, depth };
            });
            buffer!.write(words);
        } catch (error) {
            for (const t of created) t.dispose();
            if (replace) buffer?.dispose();
            if (sampler !== this.sampler) sampler?.dispose();
            throw error;
        }
        if (replace) this.buffer?.dispose();
        this.sampler = sampler;
        this.words = words;
        this.buffer = buffer!;
        const depths = passes.map(pass => pass.depth);
        this.buffer.sampledTextures = depths;
        // Bridge a single visibility gap without permanently pinning a full cascade set.
        if (fits.length || wasEmpty) {
            for (const [i, t] of this.owned.entries()) if (t !== depths[i] && !t.disposed) t.dispose();
            this.owned = maps ? [] : depths;
        }
        return passes;
    }

    dispose(): void {
        if (this.dead) return;
        this.dead = true;
        for (const t of this.owned) if (!t.disposed) t.dispose();
        this.buffer?.dispose();
        this.sampler?.dispose();
    }
}

/** Two-sided depth with the built-in material alpha test, UV selection and vertex alpha. No color attachment.
 * Standard shadow projection clears to 1, reverse camera projection to 0. Set clear=false to append draws.
 * Borrowed inputs. One indirect draw per record. The caller chooses the caster set, projection and target.
 * @example
 * const raster = new DepthRaster();
 * raster.draw(pass, resources.uploadMeshes(casters));
 * raster.draw({ depth, clipFromWorld: view.clipFromWorld }, cameraBatch, "reverse");
 * raster.dispose();
 */
export class DepthRaster {
    private readonly pipelines = new Map<boolean, GraphicsPipeline>();

    /** @internal */
    prepare(reverse: boolean): GraphicsPipeline {
        let pipeline = this.pipelines.get(reverse);
        if (!pipeline) {
            pipeline = createGraphicsPipeline({
                file: "nova/shadow.slang", defines: [...BUILTIN_MATERIAL_DEFINES], vertexEntry: "vsMain", pixelEntry: "psMain", colorFormats: [], depthFormat: "depth32float",
                cull: "none", depthTest: true, depthWrite: true, depthCompare: reverse ? "greater" : "less", instanceInput: true, name: reverse ? "nova reverse depth" : "nova shadow",
            });
            this.pipelines.set(reverse, pipeline);
        }
        return pipeline;
    }

    draw(target: Pick<ShadowPass, "depth" | "clipFromWorld">, batch: DepthDraws, mode: "shadow" | "reverse" = "shadow", clear = true): void {
        const { depth, clipFromWorld } = target, { instances, materials, args, visible, count, first = 0, visibleFirst = 0 } = batch;
        if (typeof clear !== "boolean" || depth.disposed || depth.depth !== 1 || depth.arrayLayers !== 1 || depth.format !== "depth32float" || !(depth.usage & TextureUsage.DepthStencil) ||
            clipFromWorld.length !== 16 || !clipFromWorld.every(Number.isFinite) || (mode !== "shadow" && mode !== "reverse") ||
            [instances, materials, args, visible].some(b => b.disposed) || instances.stride !== INSTANCE_FLOATS * 4 || materials.stride !== MATERIAL_FLOATS * 4 ||
            !(instances.usage & BufferUsage.Storage) || !(materials.usage & BufferUsage.Storage) ||
            !(args.usage & BufferUsage.Indirect) || !(visible.usage & BufferUsage.Vertex) ||
            ![first, visibleFirst, count].every(n => Number.isSafeInteger(n) && n >= 0) || (first + count) * 16 > args.size || (visibleFirst + count) * 4 > visible.size)
            throw new NovaError("NV-RENDER-0001", "DepthRaster needs a depth32float target, finite clip matrix, live instance/material tables and an in-bounds indirect range");
        const reverse = mode === "reverse";
        if (!count) {
            if (clear) depth.clear(undefined, reverse ? 0 : 1);
            return;
        }
        this.prepare(reverse).draw({ clipFromWorld, instances, materials }, {
            targets: [], depth, clearDepth: clear ? (reverse ? 0 : 1) : undefined,
            instanceBuffer: visible, instanceBufferOffset: visibleFirst * 4,
            indirect: { buffer: args, count, offset: first * 16 },
        });
    }

    dispose(): void {
        for (const p of this.pipelines.values()) p.dispose();
        this.pipelines.clear();
    }
}

/** Renderer adapter using the same independent map and sampler implementation as project draws.
 * @example
 * const maps = new CascadedShadows();
 * maps.update(sun, camera, bounds);
 * maps.dispose();
 */
export class CascadedShadows {
    private readonly table = new DirectionalShadowMaps();
    private readonly pipeline = new DepthRaster();
    private fitted: readonly ShadowPass[] = [];
    private recorded = 0;
    private rotation = 0;
    active = false;
    /** True when the sun of this frame asks for contact shadows. */
    contactShadows = false;
    /**
     * True when the maps only hold the casters that are not in the ray tracing structure (`Mesh.traced = false`, e.g. `Vegetation`) and the
     * sun's visibility is the product of the traced shadow ray and this map (the resolve pass multiplies them). False: the maps hold every caster.
     */
    supplement = false;

    constructor() {
        this.table.update([]);
        this.pipeline.prepare(false);
    }

    get dataBuffer(): GpuBuffer { return this.table.dataBuffer; }

    /**
     * Fits the cascades for this frame and uploads the shadow constants. `casters` are the shadow-casting meshes (used to extend
     * the near plane so tall casters behind the slice still shadow it). `supplement`: the ray traced sun shadow is on and only the untraced
     * casters go into the maps (no contact shadows then: the traced shadow and the maps are combined per pixel in the resolve pass).
     */
    update(sun: DirectionalLight | null, camera: PerspectiveCamera | null, casters: Float32Array, supplement = false): void {
        this.active = false;
        this.recorded = 0;
        this.supplement = false;
        if (!sun || !sun.castShadow || !camera) {
            if (this.fitted.length || this.table.ownedDepthBytes) this.fitted = this.table.update([]);
            this.contactShadows = false;
            return;
        }
        const size = sun.shadow.mapSize.x;
        if (sun.shadow.mapSize.y !== size) throw new NovaError("NV-RENDER-0001", "directional shadows require square maps");
        const near = camera.near, far = Math.min(sun.shadow.distance, camera.far);
        const splits: number[] = [];
        for (let i = 1; i <= CASCADES; i++) {
            const uniform = near + ((far - near) * i) / CASCADES;
            const log = near * Math.pow(far / near, i / CASCADES);
            splits.push(i === CASCADES ? far : 0.35 * uniform + 0.65 * log);
        }
        const fits = fitShadowCascades(camera, sun.getLightDirection(), splits, size, casters, sun.shadow.transition, sun.shadow.rotation);
        this.fitted = this.table.update(fits, sun.shadow);
        this.rotation = sun.shadow.rotation;
        this.active = true;
        this.supplement = supplement;
        this.contactShadows = !supplement && sun.shadow.contactLength > 0;
    }

    /** The 6 inward-facing planes (xyz normal, w distance) of cascade `c`'s light box, for GPU culling of casters. */
    planes(c: number, out: Float32Array, offset: number): void {
        out.set(this.fitted[c].planes, offset);
    }

    /** Draws the casters of cascade `c` into its map from the GPU-culled list: `args`/`visible` are the indirect records and instance indices. */
    render(c: number, instanceBuffer: GpuBuffer, materialBuffer: GpuBuffer, args: GpuBuffer, visible: GpuBuffer, capacity: number, count: number): void {
        if (!this.active) return;
        this.pipeline.draw(this.fitted[c]!, { instances: instanceBuffer, materials: materialBuffer, args, visible, count, first: (1 + c) * capacity, visibleFirst: (1 + c) * capacity });
        this.recorded |= 1 << c;
    }

    /** Map draws recorded since update(), before GPU culling. Depth bytes exclude driver padding. */
    snapshot() {
        const depthBytes = this.table.ownedDepthBytes;
        if (!depthBytes) return null;
        const cascades = this.fitted.filter((_, i) => this.recorded & (1 << i)).map(p => Object.freeze({
            rotationRadians: this.rotation, size: p.size, farMeters: Math.fround(p.far), blendStartMeters: Math.fround(p.blendStart),
            texelMeters: Math.fround(p.texelWorld), depthRangeMeters: Math.fround(p.depthRange),
        }));
        return Object.freeze({ role: !this.active ? "idle" : this.supplement ? "untraced" : "full",
            depthBytes, receiverSettings: this.table.receiverSettings, cascades: Object.freeze(cascades) } as const);
    }

    dispose(): void {
        this.table.dispose();
        this.pipeline.dispose();
    }
}
