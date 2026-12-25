// Skeletal animation: skeletons, clips, an Animator that blends clips with crossfades, additive and masked
// override layers and two-bone IK, and GPU skinning with morph targets (SkinnedMesh). Units are metres and seconds.
//
//   const gltf = await new GLTFLoader().loadAsync("assets/hero.glb");
//   scene.add(gltf.scene);
//   const anim = gltf.animator!;                       // drives the skinned meshes of gltf.scene
//   anim.play("idle");
//   onFixedUpdate((dt) => { anim.play(moving ? "walk" : "idle", { fade: 0.2 }); anim.update(dt); });
//   anim.setLayer("aim", "aim_pose", { mode: "additive", weight: 0.5 });
//   anim.setIk("leftFoot", { root: "thigh.L", mid: "shin.L", end: "foot.L", target: [0.1, 0, 0.3], pole: [0, 0.5, 1] });
//
// The pose is computed natively (engine/anim); the skin matrices go to a compute shader (nova/skin.slang) that writes the deformed
// vertices into a per-mesh buffer, so skinned meshes cull, shadow and shade like any other mesh.

import { native } from "nova-native";
import { NovaError } from "./errors";
import type { AnimLayer, ClipChannel, TwoBoneIk } from "nova-native";
import {
    BufferUsage, ComputePipeline, GpuBuffer, createBuffer, createComputePipeline, rayTracingSupported,
} from "./gpu";
import { Box3, Matrix4, Quaternion, Sphere, Vector3 } from "./math";
import type { GpuGeometry, GpuGeometryCache, GpuSceneResources } from "./render/gpuscene";
import { BufferGeometry } from "./scene/geometry";
import type { Material } from "./scene/material";
import { Mesh } from "./scene/mesh";

/**
 * The node hierarchy of a model with its rest pose. One per loaded file.
 *
 * @example
 * const skeleton = new Skeleton(["root", "hips"], [-1, 0], [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0.95, 0, 0, 0, 0, 1, 1, 1, 1]);
 * const hips = skeleton.nodeIndex("hips");   // 1
 */
export class Skeleton {
    readonly handle: number;
    private readonly rest: number[];
    private readonly index = new Map<string, number>();
    private disposed = false;
    constructor(readonly names: string[], readonly parents: number[], rest: number[]) {
        this.handle = native.animCreateSkeleton({ names, parents, rest });
        this.rest = rest.slice();
        names.forEach((n, i) => { if (!this.index.has(n)) this.index.set(n, i); });
    }
    /** Index of the node called `name`; throws when there is none. */
    nodeIndex(name: string | number): number {
        if (typeof name === "number") {
            if (!Number.isInteger(name) || name < 0 || name >= this.rest.length / 10) {
                throw new RangeError(`invalid skeleton node index ${name}`);
            }
            return name;
        }
        const i = this.index.get(name);
        if (i === undefined) throw new Error(`skeleton has no node '${name}'. Nodes: ${this.names.slice(0, 20).join(", ")}${this.names.length > 20 ? ", ..." : ""}`);
        return i;
    }
    has(name: string): boolean { return this.index.has(name); }
    /** Copies the local rest rotation of a named joint into `out` (unit quaternion). */
    restRotation(name: string, out: Quaternion): Quaternion {
        return out.fromArray(this.rest, this.nodeIndex(name) * 10 + 3).normalize();
    }
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        native.animDestroy(this.handle);
    }
}

/**
 * A sampled animation of a skeleton.
 *
 * @example
 * const clip = new AnimationClip(skeleton, "lift", 1, [{ node: 1, path: "translation", times: [0, 1], values: [0, 0.95, 0, 0, 1.2, 0] }]);
 * animator.play(clip);   // or give it to `new Animator(skeleton, [clip])` and play it by name
 */
export class AnimationClip {
    readonly handle: number;
    private readonly rotationTracks: ClipChannel[];
    constructor(readonly skeleton: Skeleton, readonly name: string, readonly duration: number, channels: ClipChannel[]) {
        this.handle = native.animCreateClip(skeleton.handle, { name, duration, channels });
        this.rotationTracks = channels.filter((c) => c.path === "rotation").map((c) => ({ ...c, times: c.times?.slice(), values: c.values?.slice() }));
    }

    /** Transfers joint rotations relative to the rest pose between rigs with compatible local axes.
     * `joints` maps source names to target names. Positions and scale remain those of the target rig.
     * @example
     * const walk = imported.animations[0]!.retargetRotations(hero.skeleton, { Hips: "hips" });
     * hero.animator.play(walk);
     */
    retargetRotations(target: Skeleton, joints: Readonly<Record<string, string>>, name = this.name): AnimationClip {
        const mapping = new Map<number, { node: number; sourceRestInv: Quaternion; targetRest: Quaternion }>();
        const targets = new Set<number>();
        for (const [source, dest] of Object.entries(joints)) {
            const node = target.nodeIndex(dest);
            if (targets.has(node)) throw new Error(`retarget: duplicate target joint '${dest}'`);
            targets.add(node);
            mapping.set(this.skeleton.nodeIndex(source), {
                node, sourceRestInv: this.skeleton.restRotation(source, new Quaternion()).invert(),
                targetRest: target.restRotation(dest, new Quaternion()),
            });
        }
        const channels: ClipChannel[] = [];
        const rotation = new Quaternion();
        for (const track of this.rotationTracks) {
            const match = mapping.get(track.node ?? -1);
            if (!match || !track.values || !track.times?.length) continue;
            const values: number[] = [];
            for (let i = 0; i < track.values.length; i += 4) {
                rotation.fromArray(track.values, i).premultiply(match.sourceRestInv).premultiply(match.targetRest).normalize();
                values.push(rotation.x, rotation.y, rotation.z, rotation.w);
            }
            channels.push({ ...track, node: match.node, values });
        }
        if (channels.length === 0) throw new Error(`retarget: '${this.name}' has no mapped rotation tracks`);
        return new AnimationClip(target, name, this.duration, channels);
    }
}

/**
 * A skin: which nodes are the joints of a mesh and their inverse bind matrices.
 *
 * @example
 * const skin = new Skin(skeleton, [0, 1], new Float32Array(32));   // joint nodes and one 4x4 inverse bind matrix (16 floats) per joint
 * console.log(skin.jointCount);   // 2
 */
export class Skin {
    readonly handle: number;
    constructor(readonly skeleton: Skeleton, readonly jointNodes: number[], inverseBind: Float32Array) {
        this.handle = native.animCreateSkin(skeleton.handle, jointNodes, Array.from(inverseBind));
    }
    get jointCount(): number { return this.jointNodes.length; }
}

/** Options of `Animator.play`: looping, speed, crossfade time and start time. */
export interface PlayOptions {
    /** Loop the clip (default true). */
    loop?: boolean;
    /** Playback speed multiplier (default 1). */
    speed?: number;
    /** Crossfade duration in seconds (default 0.2 when something else is playing, else 0). */
    fade?: number;
    /** Start time in seconds (default 0). */
    time?: number;
    /** Start the clip again (at `time`) even when it is already the current one, crossfading from the running copy. Default false. */
    restart?: boolean;
}

/** Options of `Animator.setLayer`: blend mode (blend, override, additive), weight and the joint subtree the layer affects. */
export interface LayerOptions extends PlayOptions {
    /** blend: weighted average with the other blend layers, override: replaces the pose by `weight`, additive: adds the clip's motion. */
    mode?: "blend" | "override" | "additive";
    weight?: number;
    /** Node (name or index) whose subtree the layer affects; default the whole skeleton. */
    maskRoot?: string | number;
}

/** Two-bone IK for `Animator.setIk`: the chain (root, mid, end), the target and the pole point, in model space. */
export interface IkOptions {
    root: string | number;
    mid: string | number;
    end: string | number;
    /** Where the end joint should be, model space, metres. */
    target: [number, number, number];
    /** The elbow or knee bends toward this model-space point. */
    pole?: [number, number, number];
    /** 0..1 (default 1). */
    weight?: number;
}

interface LayerState {
    name: string;
    clip: AnimationClip;
    time: number;
    timeError: number;
    speed: number;
    loop: boolean;
    weight: number;
    targetWeight: number;
    fadeRate: number;
    mode: "blend" | "override" | "additive";
    maskRoot: number;
    base: boolean;
    finished: boolean;
}

/** Plays and blends clips of one skeleton and exposes the resulting pose. Call `update(dt)` once per frame or fixed step. */
export class Animator {
    readonly instance: number;
    private readonly layers: LayerState[] = [];
    private readonly ik = new Map<string, IkOptions>();
    private readonly clips = new Map<string, AnimationClip>();
    private modelMatrices: Float32Array;
    private modelDirty = true;
    private readonly skinCache = new Map<number, { frame: number; data: Float32Array }>();
    private frame = 0;
    private disposed = false;
    /** Called after evaluating the terminal pose of a non-looping clip, including reverse arrival at zero. */
    onFinished: ((clip: string) => void) | null = null;
    /** Playback speed of the whole animator (default 1). */
    speed = 1;

    constructor(readonly skeleton: Skeleton, clips: AnimationClip[] = []) {
        this.instance = native.animCreateInstance(skeleton.handle);
        for (const c of clips) this.clips.set(c.name, c);
        this.modelMatrices = new Float32Array(skeleton.names.length * 16);
    }

    get clipNames(): string[] { return [...this.clips.keys()]; }
    /** The clip called `name` that this animator was created with. */
    clipByName(name: string): AnimationClip { return this.clipOf(name); }
    /** Name of the base clip that is (fading) in at the moment. */
    get current(): string | null {
        let best: LayerState | null = null;
        for (const l of this.layers) if (l.base && l.targetWeight > 0) best = l;
        return best?.name ?? null;
    }
    /** Normalised time (0..1) of the current base clip. */
    get progress(): number {
        let best: LayerState | null = null;
        for (const l of this.layers) if (l.base && l.targetWeight > 0) best = l;
        return best ? best.time / Math.max(1e-6, best.clip.duration) : 0;
    }

    private clipOf(clip: string | AnimationClip): AnimationClip {
        if (typeof clip !== "string") return clip;
        const c = this.clips.get(clip);
        if (!c) throw new Error(`no animation clip '${clip}'. Clips: ${this.clipNames.join(", ") || "(none)"}`);
        return c;
    }

    /** Plays a clip on the base layer, crossfading from whatever played before. Playing the same clip again does nothing. */
    play(clip: string | AnimationClip, options: PlayOptions = {}): this {
        const c = this.clipOf(clip);
        const active = this.layers.find((l) => l.base && l.targetWeight > 0);
        if (active && active.clip === c && !active.finished && !options.restart) {
            if (options.speed !== undefined) active.speed = options.speed;
            return this;
        }
        const fade = options.fade ?? (active ? 0.2 : 0);
        for (const l of this.layers) {
            if (!l.base) continue;
            l.targetWeight = 0;
            l.fadeRate = fade > 0 ? 1 / fade : Infinity;
            if (fade <= 0) l.weight = 0;
        }
        this.layers.push({
            name: c.name, clip: c, time: options.time ?? 0, timeError: 0, speed: options.speed ?? 1, loop: options.loop ?? true,
            weight: fade > 0 ? 0 : 1, targetWeight: 1, fadeRate: fade > 0 ? 1 / fade : Infinity, mode: "blend", maskRoot: -1, base: true, finished: false,
        });
        this.prune();
        return this;
    }

    /** Sets (or replaces) a named extra layer: an additive or masked override animation on top of the base layer. */
    setLayer(name: string, clip: string | AnimationClip, options: LayerOptions = {}): this {
        const c = this.clipOf(clip);
        const mode = options.mode ?? "override";
        const maskRoot = options.maskRoot === undefined ? -1 : this.skeleton.nodeIndex(options.maskRoot);
        const existing = this.layers.find((l) => !l.base && l.name === name);
        const weight = options.weight ?? 1;
        if (existing && existing.clip === c) {
            existing.targetWeight = weight;
            existing.mode = mode; existing.maskRoot = maskRoot;
            if (options.speed !== undefined) existing.speed = options.speed;
            if (options.fade !== undefined) existing.fadeRate = options.fade > 0 ? 1 / options.fade : Infinity;
            if (existing.fadeRate === Infinity) existing.weight = weight;
            return this;
        }
        if (existing) this.layers.splice(this.layers.indexOf(existing), 1);
        const fade = options.fade ?? 0;
        this.layers.push({
            name, clip: c, time: options.time ?? 0, timeError: 0, speed: options.speed ?? 1, loop: options.loop ?? true, weight: fade > 0 ? 0 : weight, targetWeight: weight,
            fadeRate: fade > 0 ? 1 / fade : Infinity, mode, maskRoot, base: false, finished: false,
        });
        return this;
    }

    /** Fades a named layer out and removes it. */
    clearLayer(name: string, fade = 0.15): this {
        const l = this.layers.find((x) => !x.base && x.name === name);
        if (!l) return this;
        l.targetWeight = 0;
        l.fadeRate = fade > 0 ? 1 / fade : Infinity;
        if (fade <= 0) l.weight = 0;
        return this;
    }

    /** Adds, updates or (with null) removes a two-bone IK constraint applied after the clips. */
    setIk(name: string, ik: IkOptions | null): this {
        if (ik) this.ik.set(name, ik); else this.ik.delete(name);
        return this;
    }

    private prune(): void {
        for (let i = this.layers.length - 1; i >= 0; i--) {
            const l = this.layers[i];
            if (l.targetWeight === 0 && l.weight <= 0) this.layers.splice(i, 1);
        }
    }

    private readonly markers = new Set<{ clip: AnimationClip; time: number; notify: (crossings: number) => void }>();

    /** Register a clip marker at (0, duration] seconds. Active target layers notify after posing, once per update
     * with signed crossing count (negative for reverse playback). Returns an unsubscribe function.
     * @example const stop = animator.onMarker("lift", 0.25, count => console.log(count));
     */
    onMarker(clip: string | AnimationClip, seconds: number, notify: (crossings: number) => void): () => void {
        const c = this.clipOf(clip);
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > c.duration || c.skeleton !== this.skeleton) {
            throw new RangeError("marker must belong to this rig and lie within (0, clip.duration]");
        }
        const marker = { clip: c, time: seconds, notify };
        this.markers.add(marker);
        return () => { this.markers.delete(marker); };
    }

    /** World position of a bone-local offset in metres, after the last pose evaluation. Supply the rig's world transform.
     * @example const tip = animator.socketPosition("hand", root.matrixWorld, new Vector3(0, 0, 1));
     */
    socketPosition(node: string | number, world: Matrix4, offset = new Vector3()): [number, number, number] {
        const point = offset.clone().applyMatrix4(this.boneMatrix(node, scratchMatrix)).applyMatrix4(world);
        return [point.x, point.y, point.z];
    }

    /** Advances the layers by `dt` seconds and poses the skeleton. */
    update(dt: number): void {
        const step = dt * this.speed;
        const events: Array<() => void> = [];
        for (const l of this.layers) {
            if (!l.finished) {
                const previous = l.time;
                // Compensated addition keeps repeated fixed steps aligned with clip markers.
                const delta = step * l.speed;
                const increment = delta - l.timeError;
                l.time = previous + increment;
                l.timeError = (l.time - previous) - increment;
                const d = l.clip.duration;
                if (d > 0) {
                    // An exact loop boundary starts a fresh sum, including backwards steps to zero.
                    const boundary = Math.round(l.time / d) * d;
                    if (delta !== 0 && Math.abs(l.time - boundary) <= 4 * Number.EPSILON * Math.max(d, Math.abs(l.time))) {
                        l.time = boundary;
                        l.timeError = 0;
                    }
                    if (l.targetWeight > 0) for (const marker of this.markers) {
                        if (marker.clip !== l.clip) continue;
                        const t = marker.time, end = l.time;
                        // Include the arriving boundary, not the departing one, even when a step spans multiple loops.
                        const count = end >= previous
                            ? l.loop ? Math.floor((end - t) / d) - Math.floor((previous - t) / d) : Number(previous < t && t <= end)
                            : l.loop ? Math.ceil((end - t) / d) - Math.ceil((previous - t) / d) : -Number(end <= t && t < previous);
                        if (count) events.push(() => marker.notify(count));
                    }
                    if (l.loop) { l.time %= d; if (l.time < 0) l.time += d; }
                    else if ((delta >= 0 && l.time >= d) || (delta < 0 && l.time <= 0)) {
                        l.time = delta < 0 ? 0 : d;
                        l.finished = true;
                        events.push(() => this.onFinished?.(l.name));
                    }
                }
            }
            if (l.weight !== l.targetWeight) {
                const delta = l.fadeRate === Infinity ? Infinity : l.fadeRate * dt;
                l.weight = l.weight < l.targetWeight ? Math.min(l.targetWeight, l.weight + delta) : Math.max(l.targetWeight, l.weight - delta);
            }
        }
        this.prune();
        const layers: AnimLayer[] = this.layers.filter((l) => l.weight > 0).map((l) => ({ clip: l.clip.handle, time: l.time, weight: l.weight, mode: l.mode, maskRoot: l.maskRoot }));
        const ik: TwoBoneIk[] = [];
        for (const k of this.ik.values()) {
            ik.push({
                root: this.skeleton.nodeIndex(k.root), mid: this.skeleton.nodeIndex(k.mid), end: this.skeleton.nodeIndex(k.end),
                target: k.target, pole: k.pole ?? [0, 0, 1], weight: k.weight ?? 1,
            });
        }
        native.animEvaluate(this.instance, layers, ik);
        this.frame++;
        this.modelDirty = true;
        for (const notify of events) notify();
    }

    /** Skin matrices (joint model matrix x inverse bind, 16 floats per joint, column-major) of the last `update`. */
    skinMatrices(skin: Skin): Float32Array {
        let entry = this.skinCache.get(skin.handle);
        if (!entry) { entry = { frame: -1, data: new Float32Array(skin.jointCount * 16) }; this.skinCache.set(skin.handle, entry); }
        if (entry.frame !== this.frame) {
            native.animReadSkin(this.instance, skin.handle, entry.data);
            entry.frame = this.frame;
        }
        return entry.data;
    }

    /** Model-space matrix of a node after the last `update` (relative to the model root, metres). */
    boneMatrix(node: string | number, target = new Matrix4()): Matrix4 {
        if (this.modelDirty) { native.animReadModel(this.instance, this.modelMatrices); this.modelDirty = false; }
        return target.fromArray(this.modelMatrices, this.skeleton.nodeIndex(node) * 16);
    }
    /** Model-space position of a node after the last `update`. */
    bonePosition(node: string | number, target = new Vector3()): Vector3 {
        return target.setFromMatrixPosition(this.boneMatrix(node, scratchMatrix));
    }

    /**
     * The local pose after the last `update`: 10 floats per node (translation xyz, rotation quaternion xyzw, scale xyz). Edit it and hand it to
     * `writeLocal` to add code-driven motion (IK, inertialization, physics blend) after the clips and before skinning.
     */
    readLocal(out = new Float32Array(this.skeleton.names.length * 10)): Float32Array {
        native.animReadLocal(this.instance, out);
        return out;
    }
    /** Replaces the local pose (layout of `readLocal`) and recomputes the model matrices and skin matrices. */
    writeLocal(data: Float32Array): void {
        native.animWriteLocal(this.instance, data);
        this.frame++;
        this.modelDirty = true;
    }

    /** Morph target weights of a node after the last `update` (empty when no clip animates them). */
    morphWeights(node: number): number[] { return native.animMorphWeights(this.instance, node); }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.markers.clear();
        native.animDestroyInstance(this.instance);
    }
}
const scratchMatrix = new Matrix4();

// ---- GPU skinning -------------------------------------------------------------------------------------------------------

let skinPipeline: ComputePipeline | null = null;
let touchPipeline: ComputePipeline | null = null;
let colorSkinPipeline: ComputePipeline | null = null;

/** What a SkinnedMesh needs from the baked file besides the bind-pose geometry. */
export interface MorphData {
    /** Float4 position delta and float4 normal delta per target and vertex (8 floats), `morphCount * vertexCount` entries. */
    deltas: Float32Array;
    count: number;
    /** Default weights from the mesh. */
    weights: number[];
    /** Skeleton node of the mesh, whose animated weights drive the targets. */
    node: number;
    names?: string[];
}

/**
 * The geometry of a SkinnedMesh: the bind pose lives in `source`, the deformed result in a GPU buffer of its own that the renderer
 * draws. It has no CPU vertex data of its own.
 *
 * @example
 * const geometry = new DeformedGeometry(baked, null, 0);   // `baked`: a BakedGeometry from the loader; no morph targets, no inflate
 * const mesh = new SkinnedMesh(geometry, material, animator, skin);
 */
export class DeformedGeometry extends BufferGeometry {
    readonly isDeformedGeometry = true;
    deformed: GpuBuffer | null = null;
    /** Last frame's deformed positions (float4 per vertex, a quarter of `deformed`): the skin pass keeps them for the motion vectors. */
    prevPositions: GpuBuffer | null = null;
    /** Frame (`frameIndex + 1`) of the last skin pass; 0 before the first. */
    lastSkinFrame = 0;
    /** Borrowed from the current renderer, as are the optional separate skin inputs. */
    bindPose: GpuBuffer | null = null;
    /** @internal */
    skinInputs: GpuBuffer | null = null;
    /** @internal Joint matrices live as long as the deformation buffers. */
    jointBuffer: GpuBuffer | null = null;
    morphBuffer: GpuBuffer | null = null;
    private gpu: GpuGeometry | null = null;
    private readonly vertices: number;

    constructor(readonly source: BufferGeometry & { bakedVertices: Float32Array; bakedIndices: Uint32Array; bakedColors?: boolean }, readonly morph: MorphData | null, inflate: number) {
        super();
        this.type = "DeformedGeometry";
        this.name = source.name;
        this.vertices = source.bakedVertices.length / 16;
        const box = (source.boundingBox ?? source.computeBoundingBox()).clone();
        // Animation moves vertices away from the bind pose; culling uses a generously inflated bound of it.
        const sphere = new Sphere().setFromBox(box);
        sphere.radius = sphere.radius * (1 + inflate) + inflate;
        this.boundingSphere = sphere;
        this.boundingBox = new Box3().setFromCenterAndSize(sphere.center, new Vector3(sphere.radius * 2, sphere.radius * 2, sphere.radius * 2));
    }
    get vertexCount(): number { return this.vertices; }
    get indexCount(): number { return this.source.bakedIndices.length; }
    computeBoundingBox(): Box3 { return this.boundingBox!; }
    computeBoundingSphere(): Sphere { return this.boundingSphere!; }
    clone(): BufferGeometry { return new DeformedGeometry(this.source, this.morph, 0); }

    /** Called by the GPU scene: the deformed vertices and the shared indices. */
    gpuGeometry(resources: GpuGeometryCache): GpuGeometry {
        const shared = resources.getGeometry(this.source);
        this.bindPose = shared.vertices;
        this.skinInputs = shared.skinInputs ?? null;
        if (this.gpu) { this.gpu.indices = shared.indices; return this.gpu; }
        this.deformed = createBuffer({
            size: Math.max(16, this.vertices * 64), usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc | (rayTracingSupported() ? BufferUsage.AccelInput : 0), name: `deformed ${this.name || "mesh"}#${this.id}`,
        });
        this.prevPositions = createBuffer({ size: Math.max(16, this.vertices * 16), usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `prev positions ${this.name || "mesh"}#${this.id}` });
        if (this.morph && this.morph.count > 0) {
            this.morphBuffer = createBuffer({ size: Math.max(16, this.morph.deltas.byteLength), stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `morph ${this.name || "mesh"}#${this.id}` });
            this.morphBuffer.write(this.morph.deltas);
        }
        this.gpu = { vertices: this.deformed, indices: shared.indices, indexCount: shared.indexCount, vertexCount: this.vertices, version: this.version, deformed: true, prevVertices: this.prevPositions };
        return this.gpu;
    }
    /** Records the frame (`frameIndex + 1`) that rewrote the vertices (see GpuGeometry.skinStamp). */
    gpuGeometryStamp(frame: number): void { if (this.gpu) this.gpu.skinStamp = frame; }
    dispose(): void {
        this.deformed?.dispose();
        this.prevPositions?.dispose();
        this.morphBuffer?.dispose();
        this.jointBuffer?.dispose();
        this.jointBuffer = this.bindPose = this.skinInputs = null;
        this.deformed = this.prevPositions = this.morphBuffer = null;
        this.lastSkinFrame = 0;
        this.gpu = null;
    }
}

/**
 * A mesh deformed on the GPU by the pose of an Animator (skin) and/or by morph targets.
 *
 * @example
 * const mesh = new SkinnedMesh(new DeformedGeometry(baked, null, 0), material, animator, skin);
 * mesh.updateInterval = 2;   // a far away character deforms every other frame
 * scene.add(mesh);
 */
export class SkinnedMesh extends Mesh {
    readonly isSkinnedMesh = true;
    private correctiveRules: readonly PoseCorrective[] = [];
    private correctivePose = new Float32Array(0);
    private readonly correctiveRotation = new Quaternion();
    /**
     * Deform only every `updateInterval`-th frame (default 1: every frame). A crowd character far away can animate at half rate: the skinning pass and
     * the ray tracing BLAS refit of the frames in between are saved. `updatePhase` spreads the meshes over the frames.
     */
    updateInterval = 1;
    updatePhase = 0;

    constructor(readonly deformedGeometry: DeformedGeometry, material: Material, public animator: Animator | null, readonly skin: Skin | null) {
        super(deformedGeometry, material);
        this.type = "SkinnedMesh";
    }

    /** Configures authored morph targets activated by local joint poses after animation and IK.
     * @example
     * mesh.setPoseCorrectives([{ joint: "elbow", target: 0, rotation: new Quaternion(0, 0, 0.7071, 0.7071), radius: 0.5 }]);
     */
    setPoseCorrectives(rules: readonly PoseCorrective[]): void {
        for (const { target, joint, radius } of rules) {
            if (!this.animator?.skeleton.has(joint) || !Number.isInteger(target) || target < 0 ||
                target >= (this.deformedGeometry.morph?.count ?? 0) || !Number.isFinite(radius) || radius <= 0) {
                throw new Error("invalid pose corrective joint, target or angular radius");
            }
        }
        this.correctiveRules = rules.map((rule) => ({ ...rule, rotation: rule.rotation.clone().normalize() }));
    }

    /** Morph target weights currently applied (animated weights win over the mesh defaults). */
    get morphWeights(): number[] {
        const m = this.deformedGeometry.morph;
        if (!m || m.count === 0) return [];
        const animated = this.animator && m.node >= 0 ? this.animator.morphWeights(m.node) : [];
        const weights = animated.length === m.count ? animated : m.weights.length === m.count ? m.weights : new Array<number>(m.count).fill(0);
        const animator = this.animator;
        if (!animator || this.correctiveRules.length === 0) return weights;
        const size = animator.skeleton.names.length * 10;
        if (this.correctivePose.length !== size) this.correctivePose = new Float32Array(size);
        animator.readLocal(this.correctivePose);
        const corrected = weights.slice();
        for (const { target, joint, rotation, radius } of this.correctiveRules) {
            const angle = this.correctiveRotation.fromArray(this.correctivePose, animator.skeleton.nodeIndex(joint) * 10 + 3).normalize().angleTo(rotation);
            const t = Math.max(0, 1 - angle / radius);
            corrected[target] = Math.max(corrected[target]!, t * t * (3 - 2 * t));
        }
        return corrected;
    }

    /** Runs the skinning compute shader for this frame (called by the renderer before it collects draws). */
    updateSkin(resources: GpuSceneResources, frame = 0): boolean {
        const g = this.deformedGeometry;
        const first = !g.deformed;
        g.gpuGeometry(resources);
        if (!first && this.updateInterval > 1 && (frame + this.updatePhase) % this.updateInterval !== 0) return false;
        g.gpuGeometryStamp(frame);
        const colored = g.source.bakedColors === true;
        const pipeline = colored ? (colorSkinPipeline ??= createComputePipeline({ file: "nova/skin.slang", entry: "main", name: "nova colored skin", defines: ["NOVA_SKIN_COLORS"] }))
            : (skinPipeline ??= createComputePipeline({ file: "nova/skin.slang", entry: "main", name: "nova skin" }));
        touchPipeline ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        const skinned = !!(this.skin && this.animator);
        if (colored && skinned && !g.skinInputs) throw new NovaError("NV-ASSET-0001", "a colored skin requires separate joint indices and weights");
        const morph = g.morph;
        const weights = this.morphWeights;
        // Pick the (at most 8) strongest targets.
        const active: Array<[number, number]> = [];
        weights.forEach((w, i) => { if (Math.abs(w) > 1e-4) active.push([i, w]); });
        active.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
        active.length = Math.min(active.length, 8);

        let joints: GpuBuffer;
        if (skinned) {
            const matrices = this.animator!.skinMatrices(this.skin!);
            if (!g.jointBuffer || g.jointBuffer.size < matrices.byteLength) {
                g.jointBuffer?.dispose();
                g.jointBuffer = createBuffer({ size: Math.max(64, matrices.byteLength), stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `joints ${this.name}` });
            }
            g.jointBuffer.write(matrices);
            joints = g.jointBuffer;
        } else {
            g.jointBuffer ??= createBuffer({ size: 64, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `joints ${this.name}` });
            joints = g.jointBuffer;
        }
        const idx = [0, 0, 0, 0, 0, 0, 0, 0], wt = [0, 0, 0, 0, 0, 0, 0, 0];
        active.forEach(([i, w], k) => { idx[k] = i; wt[k] = w; });
        // Previous positions for the motion vectors: the pose of the frame before is what `deformed` still holds. Without one (first pass, a gap of
        // frames, or a mesh deformed every n-th frame: its buffers hold the same pose between passes) the previous position is this one.
        const consecutive = frame !== 0 && g.lastSkinFrame === frame - 1 && this.updateInterval <= 1;
        const sameFrame = frame !== 0 && g.lastSkinFrame === frame;
        const prevMode = sameFrame ? 2 : consecutive ? 1 : 0;
        g.lastSkinFrame = frame;
        pipeline.dispatchThreads({
            ...(colored ? { skinInputs: g.skinInputs ?? g.bindPose! } : {}),
            src: g.bindPose!, dst: g.deformed!.uav, prev: g.prevPositions!.uav, joints, morph: g.morphBuffer ?? g.bindPose!,
            vertexCount: g.vertexCount, skinned: skinned ? 1 : 0, morphCount: morph ? active.length : 0, prevMode,
            morphIndex0: idx.slice(0, 4), morphIndex1: idx.slice(4), morphWeight0: wt.slice(0, 4), morphWeight1: wt.slice(4),
        }, [g.vertexCount]);
        touchPipeline.dispatch({ buffer: g.deformed! }, [1]);
        touchPipeline.dispatch({ buffer: g.prevPositions! }, [1]);
        return true;
    }
}

/** An authored target index and its joint-local unit quaternion, with activation radius in radians. */
export interface PoseCorrective {
    joint: string;
    target: number;
    rotation: Quaternion;
    radius: number;
}

/**
 * Linear blend of two floats; handy for blend-tree style code (`anim.setLayer("lean", clip, { weight: lerp(a, b, t) })`).
 *
 * @example
 * const weight = lerp(0, 1, 0.25);   // 0.25
 * animator.setLayer("lean", leanClip, { weight });
 */
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
