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
import type { Mesh } from "../scene/mesh";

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
    /** Per cascade: world-space sphere used to select casters. */
    private readonly spheres: Array<{ center: Vector3; radius: number; dir: Vector3; min: number; max: number; right: Vector3; up: Vector3 }> = [];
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
        this.ensureMaps(size);
        const d = this.data, u = this.dataU;
        d.fill(0);
        const dir = sun.getLightDirection();       // light travels along dir
        const upRef = Math.abs(dir.y) > 0.99 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
        const right = new Vector3().crossVectors(dir, upRef).normalize();
        const up = new Vector3().crossVectors(right, dir).normalize();
        const camPos = new Vector3().setFromMatrixPosition(camera.matrixWorld);
        const fwd = new Vector3(0, 0, -1).transformDirection(camera.matrixWorld);
        const cright = new Vector3(1, 0, 0).transformDirection(camera.matrixWorld);
        const cup = new Vector3(0, 1, 0).transformDirection(camera.matrixWorld);
        const tanV = Math.tan((camera.fov * Math.PI) / 360), tanH = tanV * camera.aspect;
        const near = camera.near, far = Math.max(near * 2, Math.min(sun.shadow.distance, camera.far));
        const splits: number[] = [];
        for (let i = 1; i <= CASCADES; i++) {
            const uniform = near + ((far - near) * i) / CASCADES;
            const log = near * Math.pow(far / near, i / CASCADES);
            splits.push(0.35 * uniform + 0.65 * log);
        }
        this.spheres.length = 0;
        let sliceNear = near;
        for (let c = 0; c < CASCADES; c++) {
            const sliceFar = splits[c];
            // Bounding sphere of the slice corners.
            const corners: Vector3[] = [];
            for (const dist of [sliceNear, sliceFar]) {
                for (const sx of [-1, 1]) {
                    for (const sy of [-1, 1]) {
                        corners.push(camPos.clone().addScaledVector(fwd, dist).addScaledVector(cright, sx * dist * tanH).addScaledVector(cup, sy * dist * tanV));
                    }
                }
            }
            const center = new Vector3();
            corners.forEach((p) => center.add(p));
            center.multiplyScalar(1 / corners.length);
            let radius = 0;
            corners.forEach((p) => { radius = Math.max(radius, p.distanceTo(center)); });
            radius = Math.ceil(radius * 16) / 16;
            // Snap the centre to shadow texels in light space.
            const texel = (2 * radius) / size;
            const cx = Math.round(center.dot(right) / texel) * texel, cy = Math.round(center.dot(up) / texel) * texel, cz = center.dot(dir);
            const snapped = new Vector3().addScaledVector(right, cx).addScaledVector(up, cy).addScaledVector(dir, cz);
            // Depth range along the light: from the farthest relevant caster behind the slice to the slice's far side.
            let tMin = -radius;
            // Light space coordinates of a caster centre: its dot products with the axes minus those of the cascade centre (hoisted out of the loop).
            const rxx = right.x, rxy = right.y, rxz = right.z, uxx = up.x, uxy = up.y, uxz = up.z, dxx = dir.x, dxy = dir.y, dxz = dir.z;
            const sr = snapped.dot(right), su = snapped.dot(up), sd = snapped.dot(dir);
            for (let k = 0; k < casters.length; k += 4) {
                const x = casters[k]!, y = casters[k + 1]!, z = casters[k + 2]!, cr = casters[k + 3]!;
                const reach = radius + cr;
                // Only casters that overlap the slice laterally can shadow it.
                const lx = x * rxx + y * rxy + z * rxz - sr;
                if (lx >= reach || lx <= -reach) continue;
                const ly = x * uxx + y * uxy + z * uxz - su;
                if (ly >= reach || ly <= -reach) continue;
                const t = x * dxx + y * dxy + z * dxz - sd - cr;
                if (t < tMin) tMin = Math.max(t, -5000) < tMin ? Math.max(t, -5000) : tMin;
            }
            const range = radius - tMin;
            const o = c * 16;
            // Column-major world -> clip: x = right . (p - c) / R, y = up . (p - c) / R, z = (dir . (p - c) - tMin) / range.
            const row = (v: Vector3, scale: number, offset: number): number[] => [v.x * scale, v.y * scale, v.z * scale, offset];
            const r0 = row(right, 1 / radius, -snapped.dot(right) / radius);
            const r1 = row(up, 1 / radius, -snapped.dot(up) / radius);
            const r2 = row(dir, 1 / range, -(snapped.dot(dir) + tMin) / range);
            const r3 = [0, 0, 0, 1];
            for (let col = 0; col < 4; col++) {
                d[o + col * 4] = r0[col]; d[o + col * 4 + 1] = r1[col]; d[o + col * 4 + 2] = r2[col]; d[o + col * 4 + 3] = r3[col];
            }
            d[64 + c] = sliceFar;
            d[68 + c] = texel;
            d[72 + c] = range;
            u[76 + c] = this.maps[c].srvIndex;
            this.spheres.push({ center: snapped, radius, dir: dir.clone(), min: tMin, max: radius, right: right.clone(), up: up.clone() });
            sliceNear = sliceFar;
        }
        d[80] = sun.shadow.normalBias; d[81] = sun.shadow.bias; d[82] = size; d[83] = CASCADES;
        d[84] = sun.shadow.contactLength; d[85] = sun.shadow.contactThickness; d[86] = sun.shadow.softness; d[87] = sun.shadow.maxPenumbra;
        this.buffer.write(d);
        this.active = true;
        this.supplement = supplement;
        this.contactShadows = !supplement && sun.shadow.contactLength > 0;
    }

    /** The 6 inward-facing planes (xyz normal, w distance) of cascade `c`'s light box, for GPU culling of casters. */
    planes(c: number, out: Float32Array, offset: number): void {
        const s = this.spheres[c];
        const sets: Array<[Vector3, number, number]> = [
            [s.right, 1, s.radius], [s.right, -1, s.radius], [s.up, 1, s.radius], [s.up, -1, s.radius], [s.dir, 1, -s.min], [s.dir, -1, s.max],
        ];
        sets.forEach(([axis, sign, extent], i) => {
            // sign * axis . (p - center) + extent >= 0
            const o = offset + i * 4;
            out[o] = axis.x * sign; out[o + 1] = axis.y * sign; out[o + 2] = axis.z * sign;
            out[o + 3] = -sign * axis.dot(s.center) + extent;
        });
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
