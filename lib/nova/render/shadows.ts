import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// Cascaded shadow maps for the sun (a DirectionalLight with castShadow = true). The cascades split the camera frustum, each is
// fitted with a stable bounding sphere and snapped to whole shadow texels so edges do not shimmer when the camera moves.
// GPU layout of ShadowData: lib/shaders/nova/shadowdata.slang.
import {
    BufferUsage, GpuBuffer, GpuTexture, GraphicsPipeline, TextureUsage, createBuffer, createGraphicsPipeline, createTexture,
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
    /** Column-major orthographic projection from world space. Clip XY spans [-1,1], standard depth spans [0,1]. */
    clipFromWorld: Float32Array;
    /** Six inward world planes as nx,ny,nz,d. Inside when dot(n, point) + d >= 0. */
    planes: Float32Array;
    /** Meters per texel and total projected depth in meters, including overlapping upstream casters. */
    texelWorld: number;
    depthRange: number;
}

/** Fit directional shadow maps without a Renderer, scene or GPU allocation. Supply an updated rigid camera
 * transform (column-major, looking down local -Z), vertical fov in degrees, aspect and near in meters.
 * `direction` is the world direction light travels. `splits` gives increasing far depths in meters, one per map.
 * `size` is the square map resolution in texels. Optional `casters` are world bounding spheres (x,y,z,radius)
 * including off-camera geometry. Without bounds only the receiver volume is guaranteed. Cost is linear in
 * maps times spheres. NV-RENDER-0001 reports invalid geometry or unrepresentable projections.
 *
 * @example
 * camera.updateMatrixWorld();
 * const maps = fitShadowCascades(camera, sun.getLightDirection(), [12, 80, 640], 2048, bounds);
 * const projection = maps[0]!.clipFromWorld; // bind to the project's depth shader
 */
export function fitShadowCascades(camera: { matrixWorld: { elements: ArrayLike<number> }; fov: number; aspect: number; near: number },
                                  direction: { x: number; y: number; z: number }, splits: ArrayLike<number>, size: number,
                                  casters: Float32Array | Float64Array = new Float32Array()): ShadowCascade[] {
    const fail = (message: string): never => { throw new NovaError("NV-RENDER-0001", "fitShadowCascades: " + message); };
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
    const up = new Vector3().crossVectors(right, dir);
    const forward = new Vector3(-e[8], -e[9], -e[10]);
    if (Math.abs(forward.lengthSq() - 1) > 1e-5) return fail("camera needs a unit forward axis");
    const position = new Vector3(e[12], e[13], e[14]);
    const tanV = Math.tan(camera.fov * Math.PI / 360), tanH = tanV * camera.aspect;
    if (casters.length % 4) return fail("caster bounds need x,y,z,radius per sphere");
    const result: ShadowCascade[] = [];
    let near = camera.near;
    for (let c = 0; c < splits.length; ++c) {
        const far = splits[c]!;
        if (!(Number.isFinite(far) && far > near)) return fail(`split ${c} must be finite and beyond ${near} m`);
        const center = position.clone().addScaledVector(forward, (near + far) / 2);
        // The far corners bound a symmetric perspective slice. Reserve half a texel for rounding on each axis.
        const radius = Math.hypot((far - near) / 2, far * tanV, far * tanH) * size / (size - 1);
        const texelWorld = 2 * radius / size;
        const snap = (axis: Vector3) => Math.round(center.dot(axis) / texelWorld) * texelWorld;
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
        result.push({ near, far, clipFromWorld, planes, depthRange, texelWorld });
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
const SHADOW_DATA_FLOATS = CASCADES * 16 + 4 * 6;

/**
 * Cascaded shadow maps of the sun: `update` fits the cascades to the camera frustum, `render` draws the casters of one cascade and `dataBuffer` is what the shaders read.
 *
 * @example
 * const shadows = new CascadedShadows();
 * shadows.update(sun, camera, casters);   // fits the cascades to the camera frustum
 * const data = shadows.dataBuffer;        // what the shaders read
 */
export class CascadedShadows {
    private maps: GpuTexture[] = [];
    private size = 0;
    private buffer: GpuBuffer;
    private readonly pipeline: GraphicsPipeline;
    private readonly data = new Float32Array(SHADOW_DATA_FLOATS);
    private readonly dataU = new Uint32Array(this.data.buffer);
    private fitted: ShadowCascade[] = [];
    active = false;
    /** True when the sun of this frame asks for contact shadows. */
    contactShadows = false;
    /**
     * True when the maps only hold the casters that are not in the ray tracing structure (`Mesh.traced = false`, e.g. `Vegetation`) and the
     * sun's visibility is the product of the traced shadow ray and this map (the resolve pass multiplies them). False: the maps hold every caster.
     */
    supplement = false;

    constructor() {
        this.buffer = createBuffer({ size: SHADOW_DATA_FLOATS * 4, stride: SHADOW_DATA_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova shadow data" });
        this.pipeline = createGraphicsPipeline({
            file: "nova/shadow.slang", defines: [...BUILTIN_MATERIAL_DEFINES], vertexEntry: "vsMain", pixelEntry: "psMain", colorFormats: [], depthFormat: "depth32float",
            cull: "none", depthTest: true, depthWrite: true, depthCompare: "less", instanceInput: true, name: "nova shadow",
        });
        this.buffer.write(this.data);
    }

    get dataBuffer(): GpuBuffer { return this.buffer; }

    private ensureMaps(size: number): void {
        if (this.size === size) return;
        this.maps.forEach((m) => m.dispose());
        this.maps = [];
        for (let i = 0; i < CASCADES; i++) {
            this.maps.push(createTexture({
                width: size, height: size, format: "depth32float", usage: TextureUsage.DepthStencil | TextureUsage.Sampled, name: `nova shadow cascade ${i}`,
            }));
        }
        this.size = size;
    }

    /**
     * Fits the cascades for this frame and uploads the shadow constants. `casters` are the shadow-casting meshes (used to extend
     * the near plane so tall casters behind the slice still shadow it). `supplement`: the ray traced sun shadow is on and only the untraced
     * casters go into the maps (no contact shadows then: the traced shadow and the maps are combined per pixel in the resolve pass).
     */
    update(sun: DirectionalLight | null, camera: PerspectiveCamera | null, casters: Float32Array, supplement = false): void {
        this.active = false;
        this.supplement = false;
        if (!sun || !sun.castShadow || !camera) {
            this.data.fill(0);
            this.buffer.write(this.data);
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
        this.fitted = fitShadowCascades(camera, sun.getLightDirection(), splits, size, casters);
        this.ensureMaps(size);
        const d = this.data;
        this.fitted.forEach((fit, c) => {
            d.set(fit.clipFromWorld, c * 16);
            d[64 + c] = fit.far;
            d[68 + c] = fit.texelWorld;
            d[72 + c] = fit.depthRange;
            this.dataU[76 + c] = this.maps[c].srvIndex;
        });
        d[80] = sun.shadow.normalBias; d[81] = sun.shadow.bias; d[82] = size; d[83] = CASCADES;
        d[84] = sun.shadow.contactLength; d[85] = sun.shadow.contactThickness; d[86] = sun.shadow.softness; d[87] = sun.shadow.maxPenumbra;
        this.buffer.write(d);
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
        this.pipeline.draw({ shadow: this.buffer, instances: instanceBuffer, materials: materialBuffer, cascade: c }, {
            targets: [], depth: this.maps[c], clearDepth: 1,
            instanceBuffer: visible, instanceBufferOffset: (1 + c) * capacity * 4,
            indirect: { buffer: args, count, offset: (1 + c) * capacity * 16 },
        });
    }

    dispose(): void {
        this.maps.forEach((m) => m.dispose());
        this.pipeline.dispose();
        this.buffer.dispose();
    }
}
