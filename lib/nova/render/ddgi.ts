import { applyRenderSettings } from "./settings";
import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// Dynamic diffuse global illumination: a grid of light probes around the camera, updated every frame with DXR inline ray
// queries. Probes store cosine convolved radiance and distance moments in octahedral atlases; the lighting pass reads them for diffuse
// indirect light and sky visibility. Shaders: nova/ddgidata (layout and lookup), ddgi_trace, ddgi_blend. `renderer.gi` configures it.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture,
} from "../gpu";
import { renderConfig } from "../app";
import type { SceneAccel } from "./accel";

const DDGI_STRIDE = 224;
const IRR_TILE = 10;   // 8 interior texels + border
const VIS_TILE = 14;   // 12 + border
const MAX_CASCADES = 3;

/** GPU resources the probe update reads (all owned by the renderer). */
export interface DdgiInputs {
    frame: GpuBuffer;
    instances: GpuBuffer;
    materials: GpuBuffer;
    lights: GpuBuffer;
    env: GpuBuffer;
    dfg: GpuTexture;
    linearClamp: GpuSampler;
}

/**
 * Settings of the probe grid (`renderer.gi`). Changing the counts, cascades or ray count recreates the grid.
 *
 * @example
 * renderer.gi.raysPerProbe = 96;
 * renderer.gi.enabled = false;   // fall back to the uniform ambient and the environment light
 */
export class GlobalIllumination {
    /** Probes are traced and used for lighting; off = the uniform ambient and the environment light the surfaces without occlusion. */
    enabled = true;

    /** Initial DDGI switch before allocating probes: explicit `gi=on|off`, then `render.gi.enabled`, then on. */
    static initialEnabled(): boolean {
        const { giSwitch, gi } = renderConfig.extra;
        if (giSwitch === "on" || giSwitch === "off") return giSwitch === "on";
        return (gi as { enabled?: boolean } | undefined)?.enabled ?? true;
    }
    /** Number of nested grids (1 to 3); each is `cascadeScale` times coarser than the previous one and follows the camera. */
    cascades = 3;
    /** Distance between probes of the finest cascade, meters. */
    spacing = 3;
    /** Ratio of the spacing of one cascade to the next finer one. */
    cascadeScale = 4;
    /** Probes per axis (x, y, z). */
    counts: [number, number, number] = [24, 12, 24];
    /** Rays per probe per frame (a multiple of 32). */
    raysPerProbe = 64;
    /**
     * Rays per probe per frame while the hybrid renderer traces its own diffuse bounce for every pixel (`traced`): the probes then only supply the
     * light of the further bounces, which is smooth, so fewer rays do (a multiple of 32; never more than `raysPerProbe`).
     */
    tracedRaysPerProbe = 32;
    /** Set by the renderer each frame: true when a per-pixel traced diffuse bounce is on (hybrid and path tracing modes). */
    traced = false;
    /** How much of the previous result stays each frame (0 to 1); higher is smoother and reacts slower to lighting changes. */
    hysteresis = 0.97;
    /** Receiver offset along the surface normal, as a fraction of the probe spacing (fights light leaking). */
    normalBias = 0.2;
    /** Receiver offset toward the viewer, as a fraction of the probe spacing. */
    viewBias = 0.1;
    /** Frames since the grid was (re)created. */
    frames = 0;

    private rayVariant = "";
    private trace: ComputePipeline | null = null;
    private blend: ComputePipeline | null = null;
    private touch: ComputePipeline | null = null;
    private rays: GpuBuffer | null = null;
    private activeRays = 64;
    private irradiance: GpuTexture | null = null;
    private visibility: GpuTexture | null = null;
    private readonly data: GpuBuffer;
    private readonly store = new ArrayBuffer(DDGI_STRIDE);
    private readonly f32 = new Float32Array(this.store);
    private readonly u32 = new Uint32Array(this.store);
    private readonly i32 = new Int32Array(this.store);
    private signature = "";
    private base: number[][] = [];
    private wasEnabled = false;

    constructor() {
        applyRenderSettings("gi", this, "enabled", "cascades", "spacing", "cascadeScale", "counts", "raysPerProbe",
            "tracedRaysPerProbe", "hysteresis", "normalBias", "viewBias");
        this.enabled = GlobalIllumination.initialEnabled();
        this.data = createBuffer({ size: DDGI_STRIDE, stride: DDGI_STRIDE, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova ddgi" });
        this.data.write(new Uint8Array(DDGI_STRIDE));
    }

    /** Heap index of the grid description buffer (the lighting passes find it through the environment data). */
    get dataIndex(): number {
        return this.data.srvIndex;
    }

    /** Number of probes in all cascades. */
    get probeCount(): number {
        return this.counts[0] * this.counts[1] * this.counts[2] * this.cascades;
    }

    private ensure(sampler: GpuSampler): boolean {
        const [nx, ny, nz] = this.counts;
        const cascades = Math.max(1, Math.min(MAX_CASCADES, Math.round(this.cascades)));
        this.raysPerProbe = Math.max(32, Math.round(this.raysPerProbe / 32) * 32);
        const rays = this.traced ? Math.min(this.raysPerProbe, Math.max(32, Math.round(this.tracedRaysPerProbe / 32) * 32)) : this.raysPerProbe;
        this.activeRays = rays;
        const signature = `${nx}x${ny}x${nz}x${cascades}x${rays}`;
        if (signature === this.signature && this.rays) return false;
        this.cascades = cascades;
        this.dispose(false);
        const probes = nx * ny * nz * cascades;
        this.rays = createBuffer({ size: rays * probes * 16, stride: 16, usage: BufferUsage.Storage, name: "nova ddgi rays" });
        this.irradiance = createTexture({
            width: nx * ny * IRR_TILE, height: nz * cascades * IRR_TILE, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ddgi irradiance",
        });
        this.visibility = createTexture({
            width: nx * ny * VIS_TILE, height: nz * cascades * VIS_TILE, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ddgi visibility",
        });
        this.signature = signature;
        this.frames = 0;
        this.base = [];
        void sampler;
        return true;
    }

    /**
     * Updates the probes for this frame: traces rays, folds them into the atlases. Call before the lighting pass. When disabled (or the
     * GPU has no ray tracing) only the empty description is kept bound so the lighting falls back to the sky.
     */
    update(accel: SceneAccel | null, camera: readonly [number, number, number], frameIndex: number, inputs: DdgiInputs, sceneY: readonly [number, number] | null = null, rayDefines: readonly string[] = []): void {
        this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        const active = this.enabled && accel !== null;
        if (!active) {
            if (this.wasEnabled) {
                this.u32.fill(0);
                this.data.write(new Uint8Array(this.store.slice(0)));
                this.wasEnabled = false;
            }
            this.touch.dispatch({ buffer: this.data }, [1]);
            return;
        }
        this.wasEnabled = true;
        const created = this.ensure(inputs.linearClamp);
        const variant = rayDefines.join("+");
        if (this.rayVariant !== variant) {
            this.trace?.dispose(); this.trace = null;
            this.rayVariant = variant; this.reset();
        }
        this.trace ??= createComputePipeline({ file: "nova/ddgi_trace.slang", entry: "main", defines: [...BUILTIN_MATERIAL_DEFINES, ...rayDefines], name: "nova ddgi trace" });
        this.blend ??= createComputePipeline({ file: "nova/ddgi_blend.slang", entry: "main", name: "nova ddgi blend" });
        const [nx, ny, nz] = this.counts;
        const perCascade = nx * ny * nz;

        // Grid placement: each cascade snaps to whole cells so probe positions never move.
        const u = this.u32, i = this.i32, f = this.f32;
        u.fill(0);
        u[0] = 1; u[1] = this.cascades; u[2] = this.irradiance!.srvIndex; u[3] = this.visibility!.srvIndex;
        u[4] = inputs.linearClamp.index; u[5] = this.activeRays; u[6] = nx * ny; u[7] = created || this.frames === 0 ? 1 : 0;
        u[8] = nx; u[9] = ny; u[10] = nz; u[11] = perCascade;
        f[12] = this.hysteresis; f[13] = this.normalBias; f[14] = this.viewBias; f[15] = 4;
        // Coarser cascades change slowly: cascade c is updated every 2^c frames (the first frame updates all of them). The updated ones are
        // always a prefix of the cascades, so one dispatch covers them; the others keep their window until their turn.
        let updated = 1;
        for (let c = 1; c < this.cascades; c++) if (this.frames === 0 || created || this.frames % (1 << c) === 0) updated = c + 1;
        const newBase: number[][] = [];
        for (let c = 0; c < this.cascades; c++) {
            const s = this.spacing * Math.pow(this.cascadeScale, c);
            // Vertically the grid stays within the extent of the scene (a camera high above a city still gets probes down at the streets).
            let centerY = camera[1];
            if (sceneY) {
                const lo = sceneY[0] - s, hi = sceneY[1] + s, height = (ny - 1) * s;
                centerY = height >= hi - lo ? (lo + hi) / 2 : Math.min(hi - height / 2, Math.max(lo + height / 2, camera[1]));
            }
            const wanted = [Math.floor(camera[0] / s) - (nx >> 1), Math.floor(centerY / s) - (ny >> 1), Math.floor(camera[2] / s) - (nz >> 1)];
            const b = c < updated ? wanted : (this.base[c] ?? wanted);
            newBase.push(b);
            const prev = this.base[c] ?? b;
            i.set([b[0]!, b[1]!, b[2]!, 0], 16 + c * 4);
            i.set([prev[0]!, prev[1]!, prev[2]!, 0], 28 + c * 4);
            f[40 + c] = s;
        }
        this.base = newBase;
        // A different random rotation of the ray directions every frame (a hash of the frame index, deterministic).
        const rot = rotationFor(frameIndex);
        f.set(rot.slice(0, 4), 44); f.set(rot.slice(4, 8), 48); f.set(rot.slice(8, 12), 52);
        this.data.write(new Uint8Array(this.store.slice(0)));

        const probes = perCascade * updated;
        this.trace.dispatch({
            instances: inputs.instances, materials: inputs.materials, lights: inputs.lights, env: inputs.env, tlas: accel!.tlas,
            frame: inputs.frame, ddgi: this.data, rays: this.rays!.uav, dfg: inputs.dfg, linearClamp: inputs.linearClamp,
            irradiance: this.irradiance, visibility: this.visibility,
        }, [this.activeRays / 32, probes]);
        const blendOne = (target: GpuTexture, mode: number): void => {
            const rows = Math.ceil((target.height * updated) / this.cascades);   // the atlas stacks the cascades along y
            this.blend!.dispatchThreads({
                ddgi: this.data, rays: this.rays, output: target.uav, mode, size: [target.width, target.height],
            }, [target.width, rows]);
        };
        blendOne(this.irradiance!, 0);
        blendOne(this.visibility!, 1);
        // The lighting passes read the atlases and the description through heap indices: make the GPU layer transition them to shader resources.
        this.touch.dispatch({ buffer: this.irradiance }, [1]);
        this.touch.dispatch({ buffer: this.visibility }, [1]);
        this.touch.dispatch({ buffer: this.data }, [1]);
        this.frames++;
    }

    /** Drops the probe history (the next frame starts from scratch). */
    reset(): void {
        this.frames = 0;
    }

    dispose(all = true): void {
        this.rays?.dispose();
        this.irradiance?.dispose();
        this.visibility?.dispose();
        this.rays = this.irradiance = this.visibility = null;
        this.signature = "";
        if (all) {
            this.trace?.dispose(); this.blend?.dispose(); this.touch?.dispose();
            this.trace = this.blend = this.touch = null;
            this.data.dispose();
        }
    }
}

/** Three rows (4 floats each, the last is padding) of a rotation matrix chosen by a hash of `n`. */
function rotationFor(n: number): number[] {
    let h = (n + 1) * 2654435761 >>> 0;
    const next = (): number => { h ^= h << 13; h >>>= 0; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; };
    next(); next();
    // Random unit quaternion (Shoemake).
    const u1 = next(), u2 = next() * 2 * Math.PI, u3 = next() * 2 * Math.PI;
    const a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
    const x = a * Math.sin(u2), y = a * Math.cos(u2), z = b * Math.sin(u3), w = b * Math.cos(u3);
    return [
        1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0,
        2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0,
        2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0,
    ];
}
