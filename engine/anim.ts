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
// The pose is computed natively (native/anim); the skin matrices go to a compute shader (nova/skin.slang) that writes the deformed
// vertices into a per-mesh buffer, so skinned meshes cull, shadow and shade like any other mesh.

import { native } from "nova-native";
import { NovaError } from "./errors";
import type { AnimLayer, ClipChannel, TwoBoneIk } from "nova-native";
import {
    BufferUsage, ComputePipeline, GpuBuffer, createBuffer, createComputePipeline, rayTracingSupported,
} from "./gpu";
import { Box3, Matrix4, Quaternion, Sphere, Vector3 } from "./math";
import type { GpuGeometry, GpuGeometryCache, VertexReadback, VertexSelection } from "./render/gpuscene";
import { BufferAttribute, BufferGeometry, floatChannel, packedChannels, packedWidths, unpackVertexAttributes } from "./scene/geometry";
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
 * const identity = new Matrix4().elements;
 * const skin = new Skin(skeleton, [0, 1], new Float32Array([...identity, ...identity]));
 * console.log(skin.jointCount);   // 2
 */
export class Skin {
    readonly handle: number;
    constructor(readonly skeleton: Skeleton, readonly jointNodes: number[] | Uint32Array, inverseBind: Float32Array) {
        this.handle = native.animCreateSkin(skeleton.handle, jointNodes, inverseBind);
    }
    get jointCount(): number { return this.jointNodes.length; }
}

/** Options of `Animator.play`: looping, speed, crossfade time and start time. */
export interface PlayOptions {
    /** Loop the clip (default true). With false, forward playback holds the final pose (非循环动画，保留最后一帧) until replaced or faded out.
     * @effect 循环时反复播放动画，关闭后正向播放结束停留在最后的姿势。Repeat the motion or hold the last pose when playback ends.
     */
    loop?: boolean;
    /** Playback speed multiplier for one animation clip (动画播放速度). 0.5 plays at half speed, default 1. */
    speed?: number;
    /** Animation crossfade duration (动画切换、平滑过渡) in seconds. Defaults to 0.2 when something else is playing, else 0. */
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

/** A single pose sample. Layers are evaluated in array order, then IK in array order. Times are
 * seconds, weights are in [0,1], and maskRoot = -1 covers the whole rig. Names identify scheduled
 * entries for project edits and do not affect evaluation. Clip resources stay on their original rig. */
export interface PoseInputs {
    layers: { name?: string; clip: AnimationClip; time: number; weight?: number;
        mode?: LayerOptions["mode"]; maskRoot?: string | number }[];
    ik: (IkOptions & { name?: string })[];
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

/** Plays and blends clips of one skeleton and exposes the resulting pose. Call `update(dt)` once per frame or fixed step.
 * @effect 随时间采样骨骼动作，得到各个关节的姿态。Sample motion over time to get a pose for every joint.
 */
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
    /** Take over posing after the clock advances and before marker and finish callbacks, including graph updates.
     * Receives editable {@link poseInputs}. Publish the desired pose with {@link evaluatePose} or {@link writeLocal}.
     * Leaving both out holds the last pose. Set null to restore the single native evaluation.
     * @effect 在动画推进后接管姿态计算，可以修改或跳过关节约束。Take over pose evaluation after playback advances and replace or skip constraints.
     */
    poseEvaluator: ((inputs: PoseInputs) => void) | null = null;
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

    /** Plays a clip on the base layer, crossfading from whatever played before. Playing the same clip again does nothing.
     *
     * @effect 切换动作时，角色默认从正在做的动作平滑过渡到新动作。When switching clips, the character blends smoothly from the current motion into the next by default.
     */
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

    /** Sets (or replaces) a named extra layer: an additive or masked override animation on top of the base layer.
     *
     * @effect 把挥手动作限制在手臂上时，角色可以一边走路一边挥手。Restricting a wave to the arm lets the character wave while continuing to walk.
     */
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

    /** Fades a named layer out and removes it.
     *
     * @effect 额外动作淡出时，受影响的部位逐渐回到其余动作决定的姿势。As the extra motion fades out, the affected body parts ease back into the pose set by the remaining motions.
     */
    clearLayer(name: string, fade = 0.15): this {
        const l = this.layers.find((x) => !x.base && x.name === name);
        if (!l) return this;
        l.targetWeight = 0;
        l.fadeRate = fade > 0 ? 1 / fade : Infinity;
        if (fade <= 0) l.weight = 0;
        return this;
    }

    /** Adds, updates or (with null) removes a two-bone IK constraint (双骨骼逆向运动学、手脚贴地) applied after the clips.
     * Solve a shoulder and elbow chain for a wrist target in model space, or a hip and knee for the ankle.
     *
     * @effect 指定手腕或脚踝目标，弯曲两段关节让手触及目标或脚底贴合地面。Bend a two-bone chain to reach a hand target or plant a foot on a surface.
     */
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

    /** Register a clip marker (动画事件、动作定时通知、触发回调、脚步同步) at (0, duration] seconds. Active target layers notify after posing, once per update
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
     * @effect 让指定位置跟随骨骼移动和转动，返回世界坐标。Track a point attached to a moving bone in world space.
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
        if (this.poseEvaluator) this.poseEvaluator(this.poseInputs());
        else this.evaluatePose({layers:this.layers, ik:[...this.ik.values()]});
        for (const notify of events) notify();
    }

    /** Snapshot active layer samples and named IK targets without advancing playback. Editing the arrays,
     * sample times, pole or target vectors does not change the scheduled animation. */
    poseInputs(): PoseInputs {
        const layers = this.layers.filter(l => l.weight > 0).map(({name,clip,time,weight,mode,maskRoot}) =>
            ({name,clip,time,weight,mode,maskRoot}));
        const ik: PoseInputs["ik"] = [];
        for (const [name,k] of this.ik) ik.push({...k,name,target:[...k.target],pole:k.pole && [...k.pole]});
        return {layers,ik};
    }

    /** Evaluate clips and two-bone IK from rest, replacing the current pose without advancing clocks or events.
     * Omit ik to inspect the pre-constraint pose, omit layers to solve from rest. Each call resamples layers.
     * To modify local transforms directly, use {@link readLocal} and {@link writeLocal} after evaluation.
     * @example const pose = animator.poseInputs(); animator.evaluatePose({layers:pose.layers});
     * const before = animator.readLocal(); animator.evaluatePose(pose);
     */
    evaluatePose(inputs: Partial<PoseInputs>): void {
        const layers: AnimLayer[] = [], ik: TwoBoneIk[] = [];
        for (const l of inputs.layers ?? []) {
            const weight = l.weight ?? 1, mode = l.mode ?? "blend";
            if (l.clip.skeleton !== this.skeleton) throw new Error(`clip '${l.clip.name}' belongs to a different skeleton`);
            if (!Number.isFinite(l.time) || !(weight >= 0 && weight <= 1) || !["blend","override","additive"].includes(mode))
                throw new RangeError(`invalid sample time, weight or mode for clip '${l.clip.name}'`);
            if (!weight) continue;
            const maskRoot = l.maskRoot === undefined || l.maskRoot === -1 ? -1 : this.skeleton.nodeIndex(l.maskRoot);
            layers.push({clip:l.clip.handle,time:l.time,weight,mode,maskRoot});
        }
        for (const k of inputs.ik ?? []) {
            const root = this.skeleton.nodeIndex(k.root), mid = this.skeleton.nodeIndex(k.mid), end = this.skeleton.nodeIndex(k.end);
            const pole = k.pole ?? [0,0,1], weight = k.weight ?? 1;
            if (this.skeleton.parents[mid] !== root || this.skeleton.parents[end] !== mid)
                throw new RangeError(`IK '${k.name ?? end}' requires a parent-child chain of three joints`);
            if (k.target.length !== 3 || !k.target.every(Number.isFinite) || pole.length !== 3 || !pole.every(Number.isFinite) ||
                !(weight >= 0 && weight <= 1)) throw new RangeError(`IK '${k.name ?? end}' needs finite target and pole triples and weight in [0,1]`);
            ik.push({root,mid,end,target:k.target,pole,weight});
        }
        native.animEvaluate(this.instance, layers, ik);
        this.frame++;
        this.modelDirty = true;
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

    /** Attach an object to an animated bone (骨骼挂点) after `update`. The matrix is relative to the model root in metres. Multiply the model world matrix by it for world space. */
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

/** What a SkinnedMesh needs from the baked file besides the bind-pose geometry. */
export interface MorphData {
    /** Float4 position delta and float4 normal delta per target and vertex (8 floats), `morphCount * vertexCount` entries. */
    deltas: Float32Array;
    count: number;
    /** Default weights from the mesh, empty for zero or one float per target. See {@link SkinnedMesh.morphWeights}. */
    weights: number[];
    /** Skeleton node of the mesh, whose animated weights drive the targets. */
    node: number;
    names?: string[];
}

/** Channels read from a submitted GPU pose. See {@link DeformedGeometry.readPose} for costs and CPU metadata. */
export type PoseChannels = "all" | "positions";

const readingPose = new WeakSet<BufferGeometry>();
function reservePoseTarget(target: BufferGeometry): void {
    if (readingPose.has(target)) throw new NovaError("NV-GEOMETRY-0001", "readPose target is already in use. Await it or supply another target");
    readingPose.add(target);
}

// A reusable target may have been edited between reads. Reject shared storage before writing any stream.
function checkPoseTarget(target: BufferGeometry, source: BufferGeometry, morph: MorphData | null): void {
    if (!(target instanceof BufferGeometry) || target.constructor !== BufferGeometry || target === source || target.bakedSkin)
        throw new NovaError("NV-GEOMETRY-0001", "readPose target needs a separate plain BufferGeometry without skin");
    const used = new Set(Object.values(source.attributes).map(a => a.array.buffer));
    if (source.index) used.add(source.index.array.buffer);
    if (source.polygonTriangles) used.add(source.polygonTriangles.buffer);
    if (source.bakedSkin) used.add(source.bakedSkin.words.buffer);
    if (morph) used.add(morph.deltas.buffer);
    if ("bakedVertices" in source && "bakedIndices" in source) {
        used.add((source.bakedVertices as Float32Array).buffer);
        used.add((source.bakedIndices as Uint32Array).buffer);
    }
    for (const a of [...Object.values(target.attributes),target.index]) {
        if (!a) continue;
        if (used.has(a.array.buffer)) throw new NovaError("NV-GEOMETRY-0001", "readPose target needs separate buffers for each channel, index and source");
        used.add(a.array.buffer);
    }
}

type Pose = {
    gpu: GpuGeometry;
    presented: number;
    sourceVersion: number;
    moving: boolean;
    weights?: Float32Array;
    matrices?: Float32Array;
};

function matchesPose(previous: Float32Array | undefined, current: ArrayLike<number>): boolean {
    if (!previous || previous.length !== current.length) return false;
    for (let i = 0; i < current.length; i++) if (previous[i] !== Math.fround(current[i]!)) return false;
    return true;
}

// Nonnegative normalized skin weights put the blend inside the union's enclosing box.
// Transform the input box by each joint using center and absolute matrix times half-extents.
function skinBounds(box: Box3, matrices: Float32Array): void {
    const c = box.getCenter(), h = box.getSize().multiplyScalar(0.5);
    const lo = new Vector3(), hi = new Vector3();
    box.makeEmpty();
    for (let i = 0; i < matrices.length; i += 16) {
        for (let k = 0; k < 3; k++) {
            const x = matrices[i+k]!, y = matrices[i+k+4]!, z = matrices[i+k+8]!;
            const mid = x*c.x + y*c.y + z*c.z + matrices[i+k+12]!;
            const radius = Math.abs(x)*h.x + Math.abs(y)*h.y + Math.abs(z)*h.z;
            const axis = k === 0 ? "x" : k === 1 ? "y" : "z";
            lo[axis] = mid - radius; hi[axis] = mid + radius;
        }
        box.expandByPoint(lo).expandByPoint(hi);
    }
}

/**
 * The geometry of a SkinnedMesh: the bind pose lives in `source`, the deformed result in a GPU buffer of its own that the renderer
 * draws. Use {@link Renderer.readPose} or {@link DeformedGeometry.readPose} for a CPU snapshot.
 * Use {@link BufferGeometry.setSkin} for procedural bind meshes. Keep the vertex count fixed after construction.
 * Source edits refresh each view on its next update. Morph deltas must match the refined vertex order.
 * CPU geometry bounds describe the inflated bind pose. Renderer uses per-view {@link GpuGeometry.poseBounds}.
 * The first use of each morph scans its position deltas once. Subsequent bounds use the weight and joint counts.
 *
 * @example
 * const geometry = new DeformedGeometry(subdivideGeometry(bindPose));   // glTF or BufferGeometry.setSkin
 * const mesh = new SkinnedMesh(geometry, material, animator, skin);
 */
export class DeformedGeometry<T extends BufferGeometry = BufferGeometry> extends BufferGeometry {
    readonly isDeformedGeometry = true;
    private readonly poses = new Map<GpuGeometryCache, Pose>();
    private current?: Pose;
    /** Current GPU vertices of the last selected view. Use {@link DeformedGeometry.gpuGeometry} for a specific cache. */
    get deformed(): GpuBuffer | null { return this.current?.gpu.vertices ?? null; }
    /** Previous displayed positions in the last selected view, float4 per vertex. Held poses have zero local motion. */
    get prevPositions(): GpuBuffer | null { return this.current?.gpu.prevVertices ?? null; }
    /** Last skin dispatch in the selected view, excluding held frames. Zero before the first or for unnumbered calls. */
    get lastSkinFrame(): number { return this.current?.gpu.skinStamp ?? 0; }
    /** Borrowed from the current renderer, as are the optional separate skin inputs. */
    bindPose: GpuBuffer | null = null;
    /** @internal */
    skinInputs: GpuBuffer | null = null;
    /** @internal Joint matrices live as long as the deformation buffers. */
    jointBuffer: GpuBuffer | null = null;
    morphBuffer: GpuBuffer | null = null;
    private activeBuffer?: GpuBuffer;
    private activeWeights = new Float32Array(0);
    private activeIndices = new Uint32Array(0);
    private readonly vertices: number;
    private readonly deltaBoxes: Box3[] = [];

    constructor(readonly source: T, readonly morph: MorphData | null = null, private readonly inflate = 0) {
        super();
        this.type = "DeformedGeometry";
        this.name = source.name;
        if ("isDeformedGeometry" in source) throw new NovaError("NV-GEOMETRY-0001", "use a bind geometry or a readPose snapshot as deformation source");
        this.vertices = source.vertexCount;
        if (morph && (!Number.isSafeInteger(morph.count) || morph.count < 0 || morph.deltas.length !== morph.count * this.vertices * 8))
            throw new NovaError("NV-GEOMETRY-0001", "expected 8 float32 deltas per morph target and vertex");
        const box = (source.boundingBox ?? source.computeBoundingBox()).clone();
        // CPU fallback before any view has computed pose bounds.
        const sphere = new Sphere().setFromBox(box);
        sphere.radius = sphere.radius * (1 + inflate) + inflate;
        this.boundingSphere = sphere;
        this.boundingBox = new Box3().setFromCenterAndSize(sphere.center, new Vector3(sphere.radius * 2, sphere.radius * 2, sphere.radius * 2));
    }
    get vertexCount(): number { return this.vertices; }
    get indexCount(): number { return this.source.indexCount; }
    computeBoundingBox(): Box3 { return this.boundingBox!; }
    computeBoundingSphere(): Sphere { return this.boundingSphere!; }
    clone(): BufferGeometry { return new DeformedGeometry(this.source, this.morph, this.inflate); }

    /** View-local 64-byte vertices and 16-byte position history, shared source indices. Call
     * {@link SkinnedMesh.updateSkin} first. The buffers live until cache release or geometry disposal. */
    gpuGeometry(resources: GpuGeometryCache): GpuGeometry {
        return this.pose(resources).gpu;
    }

    private submittedPose(resources: GpuGeometryCache) {
        const pose = this.poses.get(resources), skinFrame = pose?.gpu.skinStamp;
        if (!pose || skinFrame === undefined || pose.gpu.indices.disposed || pose.gpu.vertices.disposed || pose.sourceVersion !== this.source.version)
            throw new NovaError("NV-GEOMETRY-0001", "pose readback needs a current deformation from SkinnedMesh.updateSkin on this cache");
        return { gpu: pose.gpu, frame: pose.presented, skinFrame };
    }

    /** Read local XYZ from the submitted GPU pose in vertex order, without indices, attributes or motion history.
     * Zero-based first vertex, positive count (defaults to the remaining vertices). Returns independent float32 triples
     * with the presented frame and skin update frame. readbackBytes reports 12 bytes per requested vertex. The cache retains
     * scratch for the largest request. Keep ticking until the copy completes. Excludes project shader displacement.
     * For matching vertex order feed positions and first to {@link RigidBody.moveMesh} or {@link RigidBody.updateMesh}.
     * For fixed topology, publish incoming XYZ with {@link BufferAttribute.copyChanged} to refit picking and update draws.
     * Use {@link DeformedGeometry.readPose} for topology or {@link Renderer.readPosePositions} for the draw transform.
     * @example
     * const { positions, frame } = await mesh.deformedGeometry.readPosePositions(cache, first, count);
     */
    async readPosePositions(resources: GpuGeometryCache, first = 0, count = this.vertices - first) {
        const { gpu, frame, skinFrame } = this.submittedPose(resources);
        const positions = new Float32Array(await resources.readPositions(gpu, first, count));
        return { frame, skinFrame, first, positions, readbackBytes: positions.byteLength };
    }

    /** Read selected local GPU channels (固定拓扑、局部姿态回读) in one compact snapshot. Default position only.
     * Optional target must have the same vertex order and separate float32 channels of matching width, e.g.
     * a previous {@link DeformedGeometry.readPose}. Only selected items are updated via {@link BufferAttribute.copyChanged}.
     * Project owns the selection. Skips indices, groups, CPU data and shader displacement. Use readPose after topology
     * changes. Do not modify target until completion. See {@link GpuGeometryCache.readVertexChannels} for raw slots,
     * ranges and costs, {@link Renderer.readPoseChannels} for the submitted transform.
     * @example
     * const { frame, attributes, readbackBytes } = await geo.readPoseChannels(cache,
     *     { channels: ["position", "normal"], ranges: edits }, target);
     */
    async readPoseChannels(resources: GpuGeometryCache, selection: VertexSelection = {}, target?: BufferGeometry): Promise<VertexReadback & { frame: number; skinFrame: number }> {
        const { gpu, frame, skinFrame } = this.submittedPose(resources);
        const check = (geometry: BufferGeometry, fields: readonly typeof packedChannels[number][]) => {
            checkPoseTarget(geometry, this.source, this.morph);
            if (geometry.vertexCount !== gpu.vertexCount) throw new NovaError("NV-GEOMETRY-0001", `readPoseChannels target needs ${gpu.vertexCount} vertices in GPU order`);
            for (const k of fields) {
                const attr = geometry.attributes[k];
                if (!attr || !(attr.array instanceof Float32Array) || attr.normalized || attr.count !== gpu.vertexCount || attr.itemSize !== packedWidths[k])
                    throw new NovaError("NV-GEOMETRY-0001", `readPoseChannels target needs float32 ${k} with ${packedWidths[k]} components per vertex`);
            }
        };
        if (target !== undefined) {
            check(target, Array.isArray(selection?.channels) ? selection.channels : ["position"]);
            reservePoseTarget(target);
        }
        try {
            const version = target?.version;
            const snapshot = await resources.readVertexChannels(gpu, selection);
            if (target) {
                if (target.version !== version) throw new NovaError("NV-GEOMETRY-0001", "readPoseChannels target changed during readback");
                const fields = packedChannels.filter(k => snapshot.attributes[k]);
                check(target, fields);
                for (const k of fields) target.attributes[k]!.copyChanged(snapshot.attributes[k]!, snapshot.ranges);
            }
            return { frame, skinFrame, ...snapshot };
        } finally {
            if (target) readingPose.delete(target);
        }
    }

    /** Read the pose last submitted by {@link SkinnedMesh.updateSkin} on this cache. The returned frame
     * includes holds, skinFrame identifies the update. Queues GPU copies of 64 bytes per vertex and 4 bytes
     * per index before waiting. readbackBytes reports their sum. Returns editable local XYZ, normals, tangents, UV0/1 and authored color.
     * By default each result is independent. For streaming (连续姿态回读) pass a dedicated new BufferGeometry() as target.
     * Reuses matching channels and uint32 indices. Publishes at most one revision per reused stream for local
     * uploads and picking. {@link BufferAttribute.changesSince} reports published vertex and index ranges.
     * Like {@link BufferAttribute.copyChanged}, changed ranges may include gaps under 16 items.
     * Complete reads use 72 KiB of unpack scratch per active worker plus changed runs. GPU copies still transfer all requested data.
     * Do not share target buffers, edit during the read or use the same target concurrently. Clone to keep an old pose.
     * The cache can retain one CPU vertex buffer up to 32 MiB and, with a target, up to 8 MiB XYZ and 16 MiB index scratch.
     * For repeated multi-view reads, see {@link setReadbackCacheLimit} for device staging costs.
     * Copies source polygon groups and additional CPU channels (including vertexId and materialId) before waiting.
     * Extra channels remain in bind space, cost their byte lengths and are not transformed by the GPU.
     * Choose "positions" for collision or picking without shading channels. Keeps indices, polygon groups and vertexId.
     * Transfers 12 bytes per vertex plus 4 per index. Cache retains a scratch buffer of 12 bytes per peak requested vertex.
     * Use {@link DeformedGeometry.readPoseChannels} for sparse fields without topology.
     * No joints, project shader displacement or live physics binding. Use {@link Renderer.readPose} with Renderer.
     * @example
     * const { geometry, frame } = await mesh.deformedGeometry.readPose(cache);
     * const surface = new MeshSurfaceSampler(geometry);
     */
    async readPose(resources: GpuGeometryCache, channels: PoseChannels = "all", target?: BufferGeometry): Promise<{ frame: number; skinFrame: number; geometry: BufferGeometry; readbackBytes: number }> {
        if (channels !== "all" && channels !== "positions") throw new NovaError("NV-GEOMETRY-0001", "readPose channels must be all or positions");
        const { gpu, frame, skinFrame } = this.submittedPose(resources);
        if (target !== undefined) {
            checkPoseTarget(target, this.source, this.morph);
            reservePoseTarget(target);
        }
        try {
            const version = target?.version, positions = channels === "positions", name = this.name;
            const colored = "bakedColors" in this.source ? !!this.source.bakedColors : this.source.hasAttribute("color");
            const groups = this.source.polygonTriangles?.slice();
            const extra: Record<string, BufferAttribute> = Object.create(null);
            for (const [key, attr] of Object.entries(this.source.attributes)) {
                if (positions ? key === "vertexId" : !(packedChannels as readonly string[]).includes(key)) extra[key] = attr.clone();
            }
            const { data, topology } = await resources.readPoseData(gpu,positions,!!target);
            if (target) {
                if (target.version !== version) throw new NovaError("NV-GEOMETRY-0001", "readPose target changed during readback");
                checkPoseTarget(target, this.source, this.morph);
            }
            const geometry = target ?? new BufferGeometry(), v = new Float32Array(data);
            if (!positions) Object.assign(extra,unpackVertexAttributes(v,colored,target));
            else if (!target) extra.position = new BufferAttribute(v,3);
            else {
                extra.position = floatChannel(target,"position",gpu.vertexCount,3);
                if (extra.position === target.attributes.position) extra.position.copyChanged(v);
                else extra.position.array.set(v);
            }
            geometry.name = name;
            for (const key of Object.keys(geometry.attributes)) if (!Object.hasOwn(extra,key)) geometry.deleteAttribute(key);
            for (const [key, attr] of Object.entries(extra)) {
                const old = geometry.attributes[key];
                if (old === attr) continue;
                if (old && old.itemSize === attr.itemSize && old.normalized === attr.normalized &&
                    old.array.constructor === attr.array.constructor && old.count === attr.count) {
                    old.copyChanged(attr.array);
                } else geometry.setAttribute(key,attr);
            }
            const index = geometry.index;
            const reuseIndex = index && index.array instanceof Uint32Array && index.itemSize === 1 && !index.normalized && index.count === gpu.indexCount;
            const indices = new Uint32Array(topology);
            if (reuseIndex) index.copyChanged(indices);
            else geometry.setIndex(new BufferAttribute(indices,1));
            geometry.polygonTriangles = groups;
            if (!positions || target) resources.recyclePoseData(gpu, positions, data, reuseIndex ? topology : undefined);
            return { frame, skinFrame, geometry, readbackBytes: data.byteLength + topology.byteLength };
        } finally {
            if (target) readingPose.delete(target);
        }
    }

    /** @internal Track the exact float32 inputs per view, including changes that preserve the same bounds. */
    updatePoseBounds(pose: Pose, weights: number[], matrices?: Float32Array): void {
        if (matchesPose(pose.weights, weights) && (matrices ? matchesPose(pose.matrices, matrices) : !pose.matrices)) return;
        const box = (this.source.boundingBox ?? this.source.computeBoundingBox()).clone();
        for (let i = 0; i < weights.length; i++) {
            const w = Math.fround(weights[i]!);
            if (!w) continue;
            let range = this.deltaBoxes[i];
            if (!range) {
                const v = new Vector3(), deltas = this.morph!.deltas;
                range = new Box3();
                for (let j = i * this.vertices * 8, end = j + this.vertices * 8; j < end; j += 8)
                    range.expandByPoint(v.fromArray(deltas, j));
                this.deltaBoxes[i] = range;
            }
            box.min.addScaledVector(w > 0 ? range.min : range.max, w);
            box.max.addScaledVector(w > 0 ? range.max : range.min, w);
        }
        if (matrices) skinBounds(box, matrices);
        const bounds = new Sphere().setFromBox(box);
        bounds.radius = bounds.radius * (1 + this.inflate) + this.inflate;
        if (!Number.isFinite(bounds.radius) || !Number.isFinite(bounds.center.lengthSq()))
            throw new NovaError("NV-GEOMETRY-0001", "expected finite morph deltas and joint transforms");
        (pose.weights ??= new Float32Array(weights.length)).set(weights);
        if (!matrices) pose.matrices = undefined;
        else if (pose.matrices?.length === matrices.length) pose.matrices.set(matrices);
        else pose.matrices = matrices.slice();
        pose.gpu.poseBounds = bounds;
        pose.gpu.positionRevision = (pose.gpu.positionRevision ?? 0) + 1;
    }

    /** @internal Compact nonzero float32 targets in source order. One shared upload per dispatch. */
    activeMorphs(weights: number[]): { activeMorphs: GpuBuffer; morphCount: number } {
        if (weights.length !== (this.morph?.count ?? 0))
            throw new NovaError("NV-GEOMETRY-0001", `expected ${this.morph?.count ?? 0} morph weights, got ${weights.length}`);
        if (this.activeWeights.length < 2 * weights.length) {
            this.activeWeights = new Float32Array(2 * weights.length);
            this.activeIndices = new Uint32Array(this.activeWeights.buffer);
        }
        let morphCount = 0;
        for (let i = 0; i < weights.length; i++) {
            const weight = Math.fround(weights[i]!);
            if (!Number.isFinite(weight)) throw new NovaError("NV-GEOMETRY-0001", `morph weight ${i} must be finite in float32`);
            if (weight === 0) continue;
            this.activeIndices[morphCount * 2] = i;
            this.activeWeights[morphCount * 2 + 1] = weight;
            morphCount++;
        }
        if (!morphCount) return { activeMorphs: this.bindPose!, morphCount };
        this.activeBuffer ??= createBuffer({ size: Math.max(16, this.activeWeights.byteLength), usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `active morphs #${this.id}` });
        this.activeBuffer.write(this.activeWeights.subarray(0, 2 * morphCount));
        return { activeMorphs: this.activeBuffer, morphCount };
    }

    /** Records the frame of a custom GPU deformation for the selected view. */
    gpuGeometryStamp(frame: number): void {
        if (this.current) this.current.gpu.skinStamp = this.current.presented = frame;
    }

    /** @internal Mutable output and cadence belong to the view, never to the shared animation clock. */
    pose(resources: GpuGeometryCache): Pose {
        if (this.source.vertexCount !== this.vertices)
            throw new NovaError("NV-GEOMETRY-0001", "changed vertex count requires new DeformedGeometry and matching deformation data");
        const shared = resources.getGeometry(this.source);
        let pose = this.poses.get(resources);
        if (pose && (pose.gpu.indices !== shared.indices || pose.sourceVersion !== this.source.version)) {
            resources.release(this);
            this.version++;
            pose = undefined;
        }
        this.bindPose = shared.vertices;
        this.skinInputs = shared.skinInputs ?? null;
        if (!pose) {
            if (this.morph && this.morph.count > 0 && !this.morphBuffer) {
                this.morphBuffer = createBuffer({ size: Math.max(16, this.morph.deltas.byteLength), stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `morph ${this.name || "mesh"}#${this.id}` });
                this.morphBuffer.write(this.morph.deltas);
            }
            const vertices = createBuffer({
                size: Math.max(16, this.vertices * 64), usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc | (rayTracingSupported() ? BufferUsage.AccelInput : 0), name: `deformed ${this.name || "mesh"}#${this.id}`,
            });
            let prevVertices: GpuBuffer;
            try {
                prevVertices = createBuffer({ size: Math.max(16, this.vertices * 16), usage: BufferUsage.Storage | BufferUsage.CopySrc, name: `prev positions ${this.name || "mesh"}#${this.id}` });
            } catch (error) { vertices.dispose(); throw error; }
            const gpu = { vertices, indices: shared.indices, indexCount: shared.indexCount, vertexCount: this.vertices, version: this.version, deformed: true, prevVertices };
            pose = { gpu, presented: 0, moving: false, sourceVersion: this.source.version };
            this.poses.set(resources, pose);
            resources.releasePose.set(this.id, () => {
                vertices.dispose(); prevVertices.dispose();
                if (this.current === pose) { this.current = undefined; this.bindPose = this.skinInputs = null; }
                this.poses.delete(resources);
                resources.releasePose.delete(this.id);
            });
        }
        return this.current = pose;
    }
    dispose(): void {
        for (const cache of this.poses.keys()) cache.release(this);
        this.activeBuffer?.dispose(); this.activeBuffer = undefined; this.deltaBoxes.length = 0;
        this.morphBuffer?.dispose();
        this.jointBuffer?.dispose();
        this.jointBuffer = this.bindPose = this.skinInputs = this.morphBuffer = null;
        this.version++;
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
export class SkinnedMesh<T extends BufferGeometry = BufferGeometry> extends Mesh {
    readonly isSkinnedMesh = true;
    private correctiveRules: readonly PoseCorrective[] = [];
    private correctivePose = new Float32Array(0);
    private readonly correctiveRotation = new Quaternion();
    /**
     * Positive integer frame interval, default 1. First draw and return after a gap always refresh the pose.
     * Held frames skip skinning and ray refits. The first hold after motion copies positions on GPU once.
     * {@link SkinnedMesh.updatePhase} offsets the cadence. See {@link SkinnedMesh.updateSkin}.
     */
    updateInterval = 1;
    /** Integer frame offset. Refresh when (frame + updatePhase) is divisible by updateInterval. */
    updatePhase = 0;

    constructor(readonly deformedGeometry: DeformedGeometry<T>, material: Material, public animator: Animator | null, readonly skin: Skin | null) {
        super(deformedGeometry, material);
        this.type = "SkinnedMesh";
    }

    /** Configures authored morph targets activated by local joint poses after animation and IK.
     *
     * @effect 关节越接近指定角度，模型就越明显地呈现为该姿势制作的修正形状。As the joint nears the chosen angle, the mesh takes on more of the corrective shape made for that pose.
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

    /** Requested weights, including pose correctives. Animation overrides mesh defaults. Each skin update
     * applies all nonzero float32 weights in target order, including negative weights. Costs 8 uploaded bytes
     * per active target and one delta pair per vertex per active target. See {@link SkinnedMesh.updateSkin}
     * and {@link Renderer.readPose} for held frames and actual output. */
    get morphWeights(): number[] {
        const m = this.deformedGeometry.morph;
        if (!m || m.count === 0) return [];
        const animated = this.animator && m.node >= 0 ? this.animator.morphWeights(m.node) : [];
        const weights = animated.length ? animated : m.weights.length ? m.weights : new Array<number>(m.count).fill(0);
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

    /** Deform on GPU for this view, automatically called by Renderer. Returns true on dispatch.
     * Custom passes use one {@link GpuGeometryCache} per independent view and consecutive positive frame
     * numbers, including held frames. Zero forces a fresh pose without history. Repeated calls in one frame
     * preserve the previous pose. See {@link SkinnedMesh.morphWeights} and {@link DeformedGeometry.readPose}.
     * Each view owns 80 GPU bytes per vertex for current and previous data. Skin weights come from
     * {@link BufferGeometry.setSkin} or glTF. Normals use the inverse transpose of the blended linear map.
     * Singular blends use the remaining oriented area, or zero when that area collapses.
     * @example
     * mesh.updateSkin(cache, frame);
     * const pose = cache.getGeometry(mesh.geometry);
     * draw(pose.vertices, pose.prevVertices);
     */
    updateSkin(resources: GpuGeometryCache, frame = 0): boolean {
        if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isSafeInteger(this.updateInterval) || this.updateInterval < 1 || !Number.isSafeInteger(this.updatePhase))
            throw new NovaError("NV-GEOMETRY-0001", "updateSkin expects a nonnegative frame, positive updateInterval and integer updatePhase");
        const g = this.deformedGeometry, pose = g.pose(resources);
        const sameFrame = frame > 0 && pose.presented === frame;
        const consecutive = pose.presented > 0 && pose.presented === frame - 1;
        if ((consecutive || sameFrame) && (frame + this.updatePhase) % this.updateInterval !== 0 && pose.gpu.skinStamp !== frame) {
            if (pose.moving) resources.holdPose(pose.gpu);
            pose.moving = false;
            pose.presented = frame;
            return false;
        }
        const pipeline = skinPipeline ??= createComputePipeline({ file: "nova/skin.slang", entry: "main", name: "nova skin" });
        touchPipeline ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        const skinned = !!(this.skin && this.animator);
        const inputs = g.source.bakedSkin;
        if (skinned && (!inputs || !g.skinInputs || inputs.requiredJoints > this.skin!.jointCount))
            throw new NovaError("NV-GEOMETRY-0001", `skin has ${this.skin!.jointCount} joints, expected ${inputs?.requiredJoints ?? "influences"} from BufferGeometry.setSkin`);
        const weights = this.morphWeights;
        const morphs = g.activeMorphs(weights);
        const matrices = skinned ? this.animator!.skinMatrices(this.skin!) : undefined;
        g.updatePoseBounds(pose, weights, matrices);
        let joints: GpuBuffer;
        if (matrices) {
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
        // The current vertex buffer still holds the last displayed pose, even after a hold.
        const prevMode = sameFrame ? 2 : consecutive ? 1 : 0;
        pipeline.dispatchThreads({
            skinInputs: g.skinInputs ?? g.bindPose!,
            src: g.bindPose!, dst: g.deformed!.uav, prev: g.prevPositions!.uav, joints, morph: g.morphBuffer ?? g.bindPose!,
            vertexCount: g.vertexCount, skinned: skinned ? 1 : 0, ...morphs, prevMode,
        }, [g.vertexCount]);
        touchPipeline.dispatch({ buffer: g.deformed! }, [1]);
        touchPipeline.dispatch({ buffer: g.prevPositions! }, [1]);
        g.gpuGeometryStamp(frame);
        pose.moving = prevMode !== 0;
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
