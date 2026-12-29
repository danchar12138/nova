// The hybrid renderer's targets and passes: raster visibility buffer + ray traced shadows / reflections, the lighting split into a
// diffuse and a specular signal (resolve.slang writes them through the table of nova/hybrid.slang), denoised by NVIDIA NRD (REBLUR), recombined
// with the material factors (hybrid_composite.slang) before the forward pass, the upscaler and the post stack.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture, nativePass,
} from "../gpu";

/** Camera state NRD needs from the renderer (matrices column-major, as three.js stores them; the projections are not jittered). */
export interface HybridCamera {
    worldToView: ArrayLike<number>;
    worldToViewPrev: ArrayLike<number>;
    viewToClip: ArrayLike<number>;
    viewToClipPrev: ArrayLike<number>;
    jitter: readonly [number, number];
    jitterPrev: readonly [number, number];
    frameIndex: number;
    reset: boolean;
    frameMs: number;
}

/**
 * The textures and compute passes of the hybrid renderer: the diffuse and specular signals, their guide buffers, the NRD denoise and the recombination; `ensure` allocates them for a render size.
 *
 * @example
 * const targets = new HybridTargets();
 * const table = targets.ensure(1920, 1080);   // heap index of the table the resolve pass reads the targets through
 * targets.dispose();
 */
export class HybridTargets {
    private size = "";
    private diffuseSignal: GpuTexture | null = null;
    private specularSignal: GpuTexture | null = null;
    private normalRoughness: GpuTexture | null = null;
    private viewZ: GpuTexture | null = null;
    private diffuseFactor: GpuTexture | null = null;
    private specularFactor: GpuTexture | null = null;
    private penumbra: GpuTexture | null = null;
    private sun: GpuTexture | null = null;
    private shadow: GpuTexture | null = null;
    private sunDirection: ArrayLike<number> | null = null;
    private emission: GpuTexture | null = null;
    private guideNormals: GpuTexture | null = null;
    private diffuseOut: GpuTexture | null = null;
    private specularOut: GpuTexture | null = null;
    private table: GpuBuffer | null = null;
    private touchUav: ComputePipeline | null = null;
    private distance: ComputePipeline | null = null;
    private composite: ComputePipeline | null = null;
    private values = new Array<number>(73).fill(0);
    private tableData = new Uint32Array(16).fill(0xffffffff);
    private lightsKey = "";

    /** Creates the resolve targets. A unit world direction towards the sun enables SIGMA and its per-view history. */
    ensure(width: number, height: number, toSun: ArrayLike<number> | null = null): number {
        if (toSun && (toSun.length !== 3 || !(Math.abs(Math.hypot(toSun[0]!, toSun[1]!, toSun[2]!) - 1) < 1e-3)))
            throw new RangeError("HybridTargets.ensure expects a unit direction to the sun");
        this.sunDirection = toSun;
        const key = `${width}x${height}/${!!toSun}`;
        if (key !== this.size) {
            this.release();
            const make = (format: string, name: string, usage = TextureUsage.Sampled | TextureUsage.Storage): GpuTexture =>
                createTexture({ width, height, format, usage, name: `nova hybrid ${name}` });
            this.diffuseSignal = make("rgba16float", "diffuse signal");
            this.specularSignal = make("rgba16float", "specular signal");
            this.normalRoughness = make("rgba16float", "normal roughness");
            this.viewZ = make("r32float", "view z");
            this.diffuseFactor = make("rgba16float", "diffuse factor");
            this.specularFactor = make("rgba16float", "specular factor");
            this.emission = make("rgba16float", "emission");
            this.guideNormals = make("rgba16float", "guide normals");
            this.diffuseOut = make("rgba16float", "diffuse denoised");
            this.specularOut = make("rgba16float", "specular denoised");
            this.table ??= createBuffer({ size: 64, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova hybrid table" });
            const t = this.tableData;
            t.fill(0xffffffff);
            this.lightsKey = "";
            [this.diffuseSignal, this.specularSignal, this.normalRoughness, this.viewZ, this.diffuseFactor, this.specularFactor, this.emission]
                .forEach((tex, i) => { t[i] = tex.uavIndex; });
            t[12] = this.guideNormals.uavIndex;
            if (toSun) {
                this.penumbra = make("r16float", "sun penumbra");
                this.sun = make("rgba16float", "unshadowed sun");
                this.shadow = make("r16float", "SIGMA shadow");
                t[9] = this.penumbra.uavIndex;
                t[10] = this.sun.uavIndex;
            }
            this.table.write(t);
            this.size = key;
        }
        return this.table!.srvIndex;
    }

    /** Publishes the ReSTIR DI results (heap indices of the diffuse and specular light textures) to the resolve pass; null: none this frame. */
    publishLights(indices: readonly [number, number] | null): void {
        const key = indices ? `${indices[0]},${indices[1]}` : "";
        if (key === this.lightsKey || !this.table) return;
        this.lightsKey = key;
        this.tableData[7] = indices ? indices[0] : 0xffffffff;
        this.tableData[8] = indices ? indices[1] : 0xffffffff;
        this.table.write(this.tableData);
    }

    /** Publishes the ReSTIR GI buffers of this frame (heap indices of the reservoir and receiver buffers) to the resolve pass; null: none. */
    publishGi(indices: readonly [number, number] | null): void {
        if (!this.table) return;
        const a = indices ? indices[0] : 0xffffffff, b = indices ? indices[1] : 0xffffffff;
        if (this.tableData[13] === a && this.tableData[14] === b) return;
        this.tableData[13] = a;
        this.tableData[14] = b;
        this.table.write(this.tableData);
    }

    /** The signals the ReSTIR GI passes correct after the resolve pass. */
    get giTargets(): { diffuseSignal: GpuTexture; diffuseFactor: GpuTexture; viewZ: GpuTexture } {
        return { diffuseSignal: this.diffuseSignal!, diffuseFactor: this.diffuseFactor!, viewZ: this.viewZ! };
    }

    /** Puts the signal targets in the read-write state the resolve pass needs (it reaches them through the table). Call right before it. */
    touch(reflectionGuide = false): void {
        if (this.tableData[15] !== Number(reflectionGuide)) {
            this.tableData[15] = Number(reflectionGuide);
            this.table!.write(this.tableData);
        }
        this.touchUav ??= createComputePipeline({ file: "nova/hybrid_touch.slang", entry: "main", name: "nova hybrid touch" });
        this.touchUav.dispatch({
            t0: this.diffuseSignal!.uav, t1: this.specularSignal!.uav, t2: this.normalRoughness!.uav, t3: this.viewZ!.uav,
            t4: this.diffuseFactor!.uav, t5: this.specularFactor!.uav, t6: this.emission!.uav, t7: this.guideNormals!.uav,
            ...(this.sun ? { penumbra: this.penumbra!.uav, sun: this.sun.uav } : {}),
        }, [1]);
    }

    /** Borrowed R16F SIGMA input. See {@link Renderer.sunPenumbra}. */
    get sunPenumbra(): GpuTexture | null { return this.penumbra; }

    /** DLSS RR only. The normal target is reused as scratch by the mutually exclusive NRD reflection pass. */
    get guides(): [GpuTexture, GpuTexture, GpuTexture] {
        return [this.diffuseFactor!, this.specularFactor!, this.guideNormals!];
    }

    /** Runs NRD over the signals the resolve pass wrote. */
    denoise(motion: GpuTexture, cam: HybridCamera, width: number, height: number): void {
        const v = this.values;
        v[0] = width; v[1] = height; v[2] = cam.frameIndex; v[3] = cam.reset ? 1 : 0; v[4] = cam.frameMs;
        v[5] = cam.jitter[0]; v[6] = cam.jitter[1]; v[7] = cam.jitterPrev[0]; v[8] = cam.jitterPrev[1];
        for (let i = 0; i < 16; i++) {
            v[9 + i] = cam.worldToView[i]!;
            v[25 + i] = cam.worldToViewPrev[i]!;
            v[41 + i] = cam.viewToClip[i]!;
            v[57 + i] = cam.viewToClipPrev[i]!;
        }
        v.length = this.sunDirection ? 76 : 73;
        let signal = this.specularSignal;
        if (this.tableData[15] === 1) {
            this.distance ??= createComputePipeline({ file: "nova/hybrid_distance.slang", entry: "main", name: "nova reflection distance" });
            this.distance.dispatchThreads({
                signal, normals: this.normalRoughness, depth: this.viewZ, output: this.guideNormals!.uav, size: [width, height],
            }, [width, height]);
            signal = this.guideNormals;
        }
        const textures = [motion, this.normalRoughness, this.viewZ, this.diffuseSignal, signal, this.diffuseOut, this.specularOut];
        if (this.sunDirection) {
            textures.push(this.penumbra, this.shadow);
            for (let i = 0; i < 3; i++) v[73 + i] = this.sunDirection[i]!;
        }
        nativePass("nrd.denoise", textures, v);
    }

    /** Apply current exposure (default 1) to denoised linear diffuse and specular, then add already exposed emission. */
    combine(hdr: GpuTexture, width: number, height: number, exposure?: { frame: GpuBuffer; state: GpuBuffer }, coverage?: { table?: GpuBuffer; count: number; haze?: number; linearClamp: GpuSampler }): void {
        this.composite ??= createComputePipeline({ file: "nova/hybrid_composite.slang", entry: "main", name: "nova hybrid composite" });
        this.composite.dispatchThreads({
            diffuse: this.diffuseOut, specular: this.specularOut, diffuseFactor: this.diffuseFactor, specularFactor: this.specularFactor,
            emission: this.emission, viewZ: this.viewZ, output: hdr.uav, size: [width, height],
            ...(coverage ? { coverage: coverage.table ? coverage.count : 1, haze: coverage.haze ?? 0xffffffff, linearClamp: coverage.linearClamp, ...(coverage.table ? { layers: coverage.table } : {}) } : {}),
            ...(this.sun ? { sigma: 1, sun: this.sun, shadow: this.shadow } : {}),
            ...(exposure ? { applyExposure: 1, frame: exposure.frame, exposureState: exposure.state } : {}),
        }, [width, height]);
    }

    private release(): void {
        for (const t of [this.diffuseSignal, this.specularSignal, this.normalRoughness, this.viewZ, this.diffuseFactor, this.specularFactor,
            this.emission, this.guideNormals, this.diffuseOut, this.specularOut, this.penumbra, this.sun, this.shadow]) t?.dispose();
        this.diffuseSignal = this.specularSignal = this.normalRoughness = this.viewZ = this.diffuseFactor = this.specularFactor = null;
        this.emission = this.guideNormals = this.diffuseOut = this.specularOut = null;
        this.penumbra = this.sun = this.shadow = null;
        this.size = "";
    }

    dispose(): void {
        this.release();
        this.table?.dispose();
        this.table = null;
        this.touchUav?.dispose();
        this.touchUav = null;
        this.distance?.dispose();
        this.distance = null;
        this.composite?.dispose();
        this.composite = null;
    }
}
