// Rigid-body physics, on Jolt. Units are metres, kilograms and seconds; rotations are quaternions.
//
//   const physics = new Physics({ gravity: [0, -9.81, 0] });                       // steps at the fixed rate automatically
//   physics.addBody({ shape: "box", halfExtents: [20, 0.5, 20], motion: "static", position: [0, -0.5, 0] });
//   const ball = physics.addBody({ shape: "sphere", radius: 0.5, position: [0, 5, 0], object: mesh });   // `mesh` follows the body
//   physics.onContact((e) => { if (e.kind === "begin" && e.speed > 3) playThud(); });
//
// The world is deterministic: the same bodies, the same inputs and the same fixed step give the same state hash on every run,
// whatever the number of threads. Use `physics.stateHash()` to compare runs.

import { native } from "nova-native";
import type { BodyDesc, CharacterDesc, CharacterInput, CharacterState, ContactEvent, RayHit, WorldDesc, WorldStats } from "nova-native";
import { onDispose, onFixedUpdate, onFrame, time } from "./app";
import { Object3D } from "./scene";
import { NovaError } from "./errors";
import { Matrix4 } from "./math";

/** A 3-vector as `[x, y, z]`. */
export type Vec3 = [number, number, number];
/** A quaternion as `[x, y, z, w]`. */
export type Quat = [number, number, number, number];

/** Collision shape kinds of a body (碰撞形状). */
export type BodyShape = "box" | "sphere" | "capsule" | "cylinder" | "hull" | "mesh" | "refitMesh";
/** How a body moves: never (static), by script (kinematic) or by the simulation (dynamic). */
export type MotionType = "static" | "kinematic" | "dynamic";

/** Options of `Physics.addBody`. Defaults: 1 m box, dynamic, layer 0, friction 0.5, density 1000 kg/m^3. */
export interface BodyOptions extends BodyDesc {
    shape?: BodyShape;
    motion?: MotionType;
    /** The object that follows this body (position and rotation are copied each frame; the object must have no parent transform). */
    object?: Object3D;
}

/** What `Physics.onContact` listeners receive. */
export interface Contact {
    kind: "begin" | "end" | "sensorBegin" | "sensorEnd";
    a: RigidBody | undefined;
    b: RigidBody | undefined;
    /** World-space contact point in metres (begin events). */
    point: Vec3;
    /** Contact normal, from a to b. */
    normal: Vec3;
    /** Approach speed along the normal when the contact began, in m/s. */
    speed: number;
}

/** Result of a ray or sweep: the body that was hit (if any) and where. */
export interface Hit {
    body: RigidBody | undefined;
    /** Original zero-based triangle in the index buffer for refitMesh. Absent for other shapes. */
    triangle?: number;
    /** Distance from the origin in metres. */
    distance: number;
    point: Vec3;
    /** Surface normal, facing the origin. */
    normal: Vec3;
}

/** Rigid body (刚体) owned by one physics simulation. Created by {@link Physics.addBody}.
 * @example const body: RigidBody = physics.addBody();
 */
export class RigidBody {
    /** @internal */
    constructor(readonly world: Physics, readonly id: number, readonly motion: MotionType, readonly userData: number, public object: Object3D | undefined) {}

    /** False after `remove()` or when the world was disposed. */
    get alive(): boolean {
        return this.world.active && native.physicsBodyValid(this.id);
    }

    private get handle(): number {
        if (!this.world.active) throw new NovaError("NV-HANDLE-0001", "body belongs to a disposed or replaced physics world");
        return this.id;
    }

    /** Current pose, velocities and whether the body is awake. */
    get state(): ReturnType<typeof native.physicsBodyState> {
        return native.physicsBodyState(this.handle);
    }

    /** Teleports the body (metres, quaternion x y z w). Moving a solid wakes collision-enabled neighbours
     * near its old and new bounds. No swept contacts or travel velocity. Use {@link RigidBody.moveTo} for
     * continuous kinematic motion, e.g. a moving support (移动平台).
     *
     * @effect 关联物体直接出现在指定位置并转到指定朝向，途中没有移动过程。The linked object snaps to the chosen position and orientation without travelling through the space in between.
     */
    setTransform(position: Vec3, rotation: Quat = [0, 0, 0, 1]): void {
        native.physicsSetTransform(this.handle, position, rotation);
        if (this.object) {
            this.object.position.set(position[0], position[1], position[2]);
            this.object.quaternion.set(rotation[0], rotation[1], rotation[2], rotation[3]);
        }
    }

    /** Drives a kinematic body to a pose over `dt` seconds (default: one fixed step). */
    moveTo(position: Vec3, rotation: Quat = [0, 0, 0, 1], dt: number = time.fixedDelta): void {
        native.physicsMoveKinematic(this.handle, position, rotation, dt);
    }

    /** Sets linear (m/s) and angular (rad/s) velocity. */
    setVelocity(linear: Vec3, angular: Vec3 = [0, 0, 0]): void {
        native.physicsSetVelocity(this.handle, linear, angular);
    }

    /** Apply a single kick (刚体冲量) in N·s at the centre of mass or a world-space point. An off-centre impulse can also cause spin.
     *
     * @effect 猛推一下会改变物体的运动速度，推力偏离重心时还可能让它打转。A sudden push changes how the object moves and can also spin it if applied off center.
     */
    applyImpulse(impulse: Vec3, point?: Vec3): void {
        native.physicsApplyImpulse(this.handle, impulse, point ?? []);
    }

    /** Apply force in newtons (施加力) for the next physics step only. */
    applyForce(force: Vec3): void {
        native.physicsApplyForce(this.handle, force);
    }

    /** Update a static refitMesh (变形网格碰撞、局部更新) without replacing the body or its indices.
     * Pass all local XYZ in metres, or a nonempty slice and its zero-based first vertex. Inputs are copied now.
     * Detects unchanged vertices even in full poses. Updates affected tree bounds and wakes nearby bodies.
     * Full input still crosses the native boundary. Use a slice for a known local edit.
     * Nonfinite positions and collapsed triangles (cross product length at most 1e-6 m²) fail before publication.
     * Returns changed vertex count, triangles and nodes refitted, and retained shape bytes excluding allocator overhead.
     * Instantaneous edit without velocity. For moving support use {@link RigidBody.moveMesh}. Large deformations may slow traversal.
     * Use {@link Physics.addBody} with fresh indices for topology changes. See {@link DeformedGeometry.readPosePositions}.
     * @example
     * const body = physics.addBody({ shape: "refitMesh", motion: "static", vertices, indices });
     * const pose = await geometry.readPosePositions(cache, first, count);
     * const { refitTriangles } = body.updateMesh(pose.positions, pose.first);
     */
    updateMesh(positions: Float32Array | number[], firstVertex?: number) {
        const result = this.editMesh(positions, firstVertex, false);
        return { changedVertices: result.changedVertices!, refitTriangles: result.refitTriangles!, refitNodes: result.refitNodes!, storageBytes: result.storageBytes! };
    }

    /** Move a static refitMesh over the next physics step (变形表面速度、移动支撑). Copies local XYZ metres
     * in vertex order, or a contiguous slice starting at firstVertex. Queue one target per body before stepping.
     * Queries see the old shape until the step. The actual step duration sets velocity. Each collision substep
     * samples linear vertex motion and rejects collapsed samples before queuing. Rigid contacts use barycentric
     * velocity at each triangle manifold center, including friction. No swept triangles or character transport.
     * Increase {@link PhysicsOptions.substeps} for fast motion. Use {@link RigidBody.updateMesh} for instant edits.
     * A full input is scanned for changed regions. Motion storage tracks only moving vertices and their
     * contiguous runs, retaining peak capacity. Returns changed vertex count and retained shape bytes. See {@link Physics.stats}.
     * @example
     * const pose = await geometry.readPosePositions(cache);
     * body.moveMesh(pose.positions);
     * physics.step(dt); // autoStep: false
     */
    moveMesh(positions: Float32Array | number[], firstVertex?: number) {
        const result = this.editMesh(positions, firstVertex, true);
        return { changedVertices: result.changedVertices!, storageBytes: result.storageBytes! };
    }

    private editMesh(positions: Float32Array | number[], firstVertex: number | undefined, move: boolean) {
        if (firstVertex !== undefined && (!Number.isSafeInteger(firstVertex) || firstVertex < 0 || firstVertex > 0x7fffffff))
            throw new RangeError(`${move ? "moveMesh" : "updateMesh"} expects a nonnegative integer firstVertex`);
        return native.physicsUpdateMesh(this.handle, positions, firstVertex ?? -1, move);
    }

    /** Removes the body. Removing a solid wakes collision-enabled neighbours near its bounds. */
    remove(): void {
        this.world.removeBody(this);
    }
}

// Check the transform before mutating native state. Character capsules stay in world metres.
function feetTransform(object: Object3D | undefined, inverse: Matrix4): Matrix4 | undefined {
    if (!object) return undefined;
    if (!object.matrixAutoUpdate) throw new RangeError("linked character requires matrixAutoUpdate");
    const parent = object.parent;
    if (!parent) return undefined;
    parent.updateWorldMatrix(true, false);
    const det = parent.matrixWorld.determinant();
    if (!Number.isFinite(det) || det === 0) throw new RangeError("character parent must be invertible");
    return inverse.copy(parent.matrixWorld).invert();
}

function placeFeet(object: Object3D | undefined, p: Vec3, inverse?: Matrix4): void {
    if (!object) return;
    object.position.set(p[0], p[1], p[2]);
    if (inverse) object.position.applyMatrix4(inverse);
}

/** A character controller (capsule). Created by `Physics.addCharacter`.
 * @example const controller: Character = physics.addCharacter();
 */
export class Character {
    private readonly inverse = new Matrix4();
    /** World position of the feet in metres. */
    readonly position: Vec3;
    /** State after the last move or teleport. */
    state: CharacterState;

    /** @internal */
    constructor(readonly world: Physics, readonly id: number, position: Vec3, public object: Object3D | undefined) {
        this.position = position;
        this.state = { position: [...position], velocity: [0, 0, 0], onGround: false, slipping: false, groundNormal: [0, 1, 0], groundBody: 0 };
    }

    /**
     * Moves the character for `dt` seconds (default: one fixed step) and returns its new state. Call it once per fixed step.
     * `input.velocity` is the wanted horizontal velocity in m/s; `input.jumpSpeed` makes it jump when it stands on ground.
     *
     * @effect 角色沿指定方向移动，着地时可以起跳。The character moves in the chosen direction and can jump while grounded.
     */
    move(input: CharacterInput, dt: number = time.fixedDelta): CharacterState {
        const inverse = feetTransform(this.object, this.inverse);
        return this.publish(native.physicsUpdateCharacter(this.id, input, dt), inverse);
    }

    private publish(s: CharacterState, inverse?: Matrix4): CharacterState {
        this.state = s;
        const p = s.position as Vec3;
        this.position[0] = p[0];
        this.position[1] = p[1];
        this.position[2] = p[2];
        placeFeet(this.object, this.position, inverse);
        return s;
    }

    /** Teleports the character (feet position, metres) and clears its velocity. */
    teleport(position: Vec3): void {
        const inverse = feetTransform(this.object, this.inverse);
        this.publish(native.physicsTeleportCharacter(this.id, position), inverse);
    }

    /** Removes the character from the world. */
    remove(): void {
        native.physicsRemoveCharacter(this.id);
    }
}

/** Options of the `Physics` constructor. */
export interface PhysicsOptions extends WorldDesc {
    /** Body-pair cache budget (minimum 4). Exhaustion is reported by {@link Physics.step}. */
    maxBodyPairs?: number;
    /** Contact constraint budget (minimum 4). Moving meshes keep separate triangle contacts. */
    maxContactConstraints?: number;
    /** Collision samples per step (positive integer, default 1). Samples mesh motion at each substep end. */
    substeps?: number;
    /** Position solver tolerance in metres (default 0.02). Smaller tolerances reduce resting overlap but may disturb stacks.
     * This is not a hard penetration limit. Check the effective value and step cost with {@link Physics.stats}. */
    penetrationSlop?: number;
    /**
     * When true (default) the world steps itself in `onFixedUpdate` (at `time.fixedDelta`, usually 1/60 s) and copies the poses
     * into the linked objects once per frame. Set false to call `step()` and `sync()` yourself.
     */
    autoStep?: boolean;
}

/** The physics world. One per game; creating a new one replaces the previous one. */
export class Physics {
    // One shared description per batch until a particular body is observed. Bulk reads never wrap it.
    private readonly bodies = new Map<number, RigidBody | { motion: MotionType; userData: number; object?: never }>();
    private readonly contactListeners = new Set<(contact: Contact) => void>();
    private readonly unsubscribe: Array<() => void> = [];
    private recordBuffer: Uint8Array;
    private disposed = false;
    private static current: Physics | undefined;

    /** True while this world owns the native simulation. Creating a new Physics disposes the previous one. */
    get active(): boolean { return Physics.current === this; }

    constructor(options: PhysicsOptions = {}) {
        const { autoStep = true, ...desc } = options;
        Physics.current?.dispose();
        native.physicsCreate(desc);
        Physics.current = this;
        this.recordBuffer = new Uint8Array(32 * 1024);
        if (autoStep) {
            this.unsubscribe.push(onFixedUpdate(() => this.step()));
            this.unsubscribe.push(onFrame(() => this.sync()));
        }
        onDispose(() => this.dispose());
    }

    /** Create a rigid body with a collision shape (碰撞体). Dynamic bodies respond to gravity (重力) during simulation. Static mesh inputs copy local XYZ (Float32Array, metres) and triangle
     * indices (Uint32Array, zero-based) or ordinary arrays. Later edits do not update the body.
     * Choose shape "refitMesh" for {@link RigidBody.updateMesh} edits or {@link RigidBody.moveMesh} motion. It retains float32 positions,
     * face adjacency and a spatial index, accepts nondegenerate triangles only and preserves original triangle IDs.
     * Use consistent counterclockwise winding for one-sided contacts. See {@link DeformedGeometry.readPosePositions}.
     *
     * @effect 让物体在重力下掉落、相互碰撞或被撞倒。Dynamic bodies fall under gravity and can knock each other over on impact.
     */
    addBody(options: BodyOptions = {}): RigidBody {
        const { object, ...desc } = options;
        if (object && !options.position) desc.position = [object.position.x, object.position.y, object.position.z];
        if (object && !options.rotation) desc.rotation = [object.quaternion.x, object.quaternion.y, object.quaternion.z, object.quaternion.w];
        const id = native.physicsCreateBody(desc);
        const body = new RigidBody(this, id, (desc.motion ?? "dynamic") as MotionType, desc.userData ?? 0, object);
        this.bodies.set(id, body);
        return body;
    }

    /**
     * Creates many bodies that share one shape and material. `transforms` holds 7 numbers per body (x y z qx qy qz qw).
     * Returns handles in input order. One map entry per handle shares the batch motion and userData.
     * Contacts, hits, overlaps and {@link body} create the same RigidBody on first access. {@link bulkRead}
     * does not allocate wrappers. To link objects individually or use refitMesh, use {@link addBody}.
     */
    addBodies(options: BodyOptions, transforms: Float32Array): Uint32Array {
        if (!this.active) throw new NovaError("NV-HANDLE-0001", "cannot add bodies to a disposed physics world");
        if (options.object) throw new RangeError("use addBody to link an individual object");
        const ids = Uint32Array.from(native.physicsCreateBodies(options, transforms));
        const batch = { motion: options.motion ?? "dynamic", userData: options.userData ?? 0 };
        for (const id of ids) this.bodies.set(id, batch);
        return ids;
    }

    private resolveBody(id: number): RigidBody | undefined {
        const entry = this.bodies.get(id);
        if (!entry || entry instanceof RigidBody) return entry;
        const body = new RigidBody(this, id, entry.motion, entry.userData, undefined);
        this.bodies.set(id, body);
        return body;
    }

    /** Resolve a body handle. Motion and userData come from creation. For a handle created directly
     * through the native API specify its motion (default dynamic). A conflicting motion is an error. */
    body(id: number, motion?: MotionType): RigidBody {
        if (!this.active) throw new NovaError("NV-HANDLE-0001", "cannot resolve a body in a disposed physics world");
        const body = this.resolveBody(id);
        if (body) {
            if (motion !== undefined && motion !== body.motion)
                throw new RangeError(`body ${id} has motion '${body.motion}', received '${motion}'`);
            return body;
        }
        const state = native.physicsBodyState(id);
        const external = new RigidBody(this, id, motion ?? "dynamic", state.userData ?? 0, undefined);
        this.bodies.set(id, external);
        return external;
    }

    /** Removes a body. See {@link RigidBody.remove} for sleeping neighbours. */
    removeBody(body: RigidBody): void {
        if (body.world !== this || !this.active) throw new NovaError("NV-HANDLE-0001", "body does not belong to this active physics world");
        native.physicsRemoveBody(body.id);
        this.bodies.delete(body.id);
    }

    /** Creates a capsule in world metres. An optional linked object supplies its initial world position
     * unless position is explicit. The capsule drives the object origin, preserving local rotation and scale. */
    addCharacter(options: CharacterDesc & { object?: Object3D } = {}): Character {
        const { object, ...desc } = options;
        const inverse = object && feetTransform(object, new Matrix4());
        if (object && !options.position) {
            const p = object.getWorldPosition();
            desc.position = [p.x, p.y, p.z];
        }
        const id = native.physicsCreateCharacter(desc);
        if (options.position) placeFeet(object, options.position as Vec3, inverse);
        return new Character(this, id, [...(desc.position ?? [0, 0, 0])] as Vec3, object);
    }

    /** Creates a constraint (fixed, point, hinge, distance, slider) between two bodies, or a body and the world (bodyB = null).
     *
     * @effect 用铰链连接的物体能绕指定轴转动，设定角度上下限后只能在该范围内摆动。A hinged object pivots around the chosen axis and swings only within the angular limits when set.
     */
    addConstraint(options: { type: "fixed" | "point" | "hinge" | "distance" | "slider"; bodyA: RigidBody; bodyB?: RigidBody | null; anchor?: Vec3; axis?: Vec3; limitMin?: number; limitMax?: number }): { remove(): void } {
        const id = native.physicsCreateConstraint({
            type: options.type,
            bodyA: options.bodyA.id,
            bodyB: options.bodyB?.id ?? 0,
            anchor: options.anchor,
            axis: options.axis,
            limitMin: options.limitMin,
            limitMax: options.limitMax,
        });
        return { remove: () => native.physicsRemoveConstraint(id) };
    }

    /** Makes two collision layers (0..15) collide or not (all pairs collide by default).
     *
     * @effect 关闭两层之间的碰撞后，分属这两层的物体相遇时可以互相穿过。Disabling collisions between two layers lets objects on opposite layers pass through each other.
     */
    setLayerCollision(a: number, b: number, collide: boolean): void {
        native.physicsSetLayerCollision(a, b, collide);
    }

    /** Advances by `dt` seconds (default one fixed step, maximum 0.1 s), consumes mesh targets and collects contacts.
     * If contact capacity runs out, throws after advancing and drops that step's partial events. Check
     * {@link Physics.stats} and restart from the previous state with a larger capacity. */
    step(dt: number = time.fixedDelta): void {
        native.physicsStep(dt);
        if (this.contactListeners.size > 0) {
            for (const e of native.physicsDrainEvents()) this.dispatch(e);
        } else {
            native.physicsDrainEvents();
        }
    }

    private dispatch(e: ContactEvent): void {
        const contact: Contact = {
            kind: e.kind as Contact["kind"],
            a: this.resolveBody(e.a ?? 0),
            b: this.resolveBody(e.b ?? 0),
            point: (e.point ?? [0, 0, 0]) as Vec3,
            normal: (e.normal ?? [0, 0, 0]) as Vec3,
            speed: e.speed ?? 0,
        };
        for (const listener of [...this.contactListeners]) listener(contact);
    }

    /** Report sensorBegin/sensorEnd for trigger volumes (进入或离开区域的触发事件) and contacts (接触) on bodies with `contactEvents: true`. @returns an unsubscribe function. */
    onContact(listener: (contact: Contact) => void): () => void {
        this.contactListeners.add(listener);
        return () => void this.contactListeners.delete(listener);
    }

    /**
     * Reads the poses of all awake bodies (and of bodies that fell asleep since the last read) into `callback(id, x, y, z, qx, qy, qz, qw)`.
     * `sync()` uses it to move linked objects; call it yourself for bodies created with `addBodies`.
     */
    bulkRead(callback: (id: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number) => void): number {
        let count = native.physicsReadActive(this.recordBuffer);
        if (count * 32 > this.recordBuffer.byteLength) {
            this.recordBuffer = new Uint8Array(Math.ceil((count * 1.5) / 1024) * 1024 * 32);
            count = native.physicsReadActive(this.recordBuffer);
        }
        const u32 = new Uint32Array(this.recordBuffer.buffer, 0, count * 8);
        const f32 = new Float32Array(this.recordBuffer.buffer, 0, count * 8);
        for (let i = 0; i < count; i++) {
            const o = i * 8;
            callback(u32[o]!, f32[o + 1]!, f32[o + 2]!, f32[o + 3]!, f32[o + 4]!, f32[o + 5]!, f32[o + 6]!, f32[o + 7]!);
        }
        return count;
    }

    /** Copies the poses of moving bodies into their linked objects. Called every frame when `autoStep` is on. */
    sync(): void {
        this.bulkRead((id, x, y, z, qx, qy, qz, qw) => {
            const object = this.bodies.get(id)?.object;
            if (!object) return;
            object.position.set(x, y, z);
            object.quaternion.set(qx, qy, qz, qw);
        });
    }

    private toHit(h: RayHit): Hit | null {
        if (!h.hit) return null;
        return { body: this.resolveBody(h.body ?? 0), ...(h.triangle !== undefined && h.triangle >= 0 ? { triangle:h.triangle } : {}), distance: h.distance ?? 0, point: (h.point ?? [0, 0, 0]) as Vec3, normal: (h.normal ?? [0, 1, 0]) as Vec3 };
    }

    /** Closest hit of a ray; `layerMask` has bit n set for layer n (default: all layers). Sensors are ignored. */
    raycast(origin: Vec3, direction: Vec3, maxDistance = 1000, options: { layerMask?: number; ignore?: RigidBody } = {}): Hit | null {
        return this.toHit(native.physicsRaycast(origin, direction, maxDistance, options.layerMask ?? 0xffff, options.ignore?.id ?? 0));
    }

    /** Closest contact per body on a world segment in metres, sorted nearest first. Shares raycast layers,
     * sensors and body identity. Filter the result for project-specific hits or propagation. A compound
     * counts once even if several parts intersect. An empty segment returns no hits.
     * @example const target = world.segmentHits(start, end).find(hit => hit.body === selected);
     */
    segmentHits(start: Vec3, end: Vec3, options: { layerMask?: number; ignore?: RigidBody } = {}): Hit[] {
        const d: Vec3 = [end[0]-start[0], end[1]-start[1], end[2]-start[2]];
        const length = Math.hypot(...d);
        if (![...start, ...end, length].every(n => Number.isFinite(Math.fround(n)))) throw new RangeError("expected finite segment");
        if (!length) return [];
        const dir: Vec3 = [d[0]/length, d[1]/length, d[2]/length];
        return native.physicsRaycastBodies(start, dir, length, options.layerMask ?? 0xffff, options.ignore?.id ?? 0).map(h => this.toHit(h)!);
    }

    /** Closest hit of a sphere swept along `direction` (use it for cameras and thick rays, 镜头避障、墙体遮挡检测). */
    sweepSphere(origin: Vec3, direction: Vec3, maxDistance: number, radius: number, options: { layerMask?: number; ignore?: RigidBody } = {}): Hit | null {
        return this.toHit(native.physicsSweepSphere(origin, direction, maxDistance, radius, options.layerMask ?? 0xffff, options.ignore?.id ?? 0));
    }

    /** First impact along an ordered polyline, sweeping a sphere of radius metres. Returns cumulative distance in metres,
     * segment index and interpolant. Sample a rotating socket at simulation substeps; chords are not a swept blade volume.
     * @example const hit = physics.sweepPath([previousTip, tip], 0.02, { ignore: owner });
     */
    sweepPath(points: readonly Vec3[], radius: number, options: { layerMask?: number; ignore?: RigidBody } = {}):
        (Hit & { segment: number; fraction: number }) | null {
        if (!Number.isFinite(radius) || radius <= 0 || points.some(p => !p.every(Number.isFinite))) {
            throw new RangeError("expected finite waypoints and positive radius");
        }
        let distance = 0;
        for (let i = 1; i < points.length; ++i) {
            const a = points[i - 1]!, b = points[i]!;
            const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            const length = Math.hypot(...d);
            if (!length) continue;
            const hit = this.sweepSphere(a, [d[0] / length, d[1] / length, d[2] / length], length, radius, options);
            if (hit) return { ...hit, segment: i - 1, fraction: hit.distance / length, distance: distance + hit.distance };
            distance += length;
        }
        return null;
    }

    /** Limit a camera boom by sphere cast from a clear pivot (跟拍镜头防穿墙). All distances in metres. Does not depenetrate a blocked pivot.
     * @example const { position } = physics.limitCamera(pivot, desired, 0.12, { ignore: player });
     */
    limitCamera(pivot: Vec3, desired: Vec3, radius: number, options: { layerMask?: number; ignore?: RigidBody; margin?: number } = {}):
        { position: Vec3; hit: Hit | null } {
        const margin = options.margin ?? 0;
        if (!Number.isFinite(margin) || margin < 0) throw new RangeError("expected nonnegative camera margin");
        const hit = this.sweepPath([pivot, desired], radius, options);
        if (!hit) return { position: [...desired], hit };
        const distance = Math.hypot(desired[0] - pivot[0], desired[1] - pivot[1], desired[2] - pivot[2]);
        const t = Math.max(0, hit.distance - margin) / distance;
        return { position: pivot.map((x, i) => x + (desired[i]! - x) * t) as Vec3, hit };
    }

    /** The bodies that overlap a sphere. */
    overlapSphere(center: Vec3, radius: number, layerMask = 0xffff): RigidBody[] {
        const out: RigidBody[] = [];
        for (const id of native.physicsOverlapSphere(center, radius, layerMask)) {
            const b = this.resolveBody(id);
            if (b) out.push(b);
        }
        return out;
    }

    /** Wireframe lines of bodies near `center` (default: everything within 50 m) and all constraints. */
    debugLines(center: Vec3 = [0, 0, 0], radius = 50, shapes = true): { positions: Float32Array; colors: Uint32Array } {
        const d = native.physicsDebugLines(center, radius, shapes);
        return { positions: Float32Array.from(d.positions ?? []), colors: Uint32Array.from(d.colors ?? []) };
    }

    /** 16 hex digits for nonstatic body transforms and velocities plus character positions and velocities.
     * Excludes static geometry, including {@link RigidBody.updateMesh} edits and {@link RigidBody.moveMesh} targets. */
    stateHash(): string {
        return native.physicsStateHash();
    }

    /** Actual collision substeps, penetration tolerance (metres), pending and executed mesh motion, body counts and last step time (ms). */
    stats(): WorldStats {
        return native.physicsStats();
    }

    /** Destroys the world. Called automatically on hot reload. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const u of this.unsubscribe.splice(0)) u();
        this.bodies.clear();
        if (Physics.current === this) {
            Physics.current = undefined;
            native.physicsDestroy();
        }
    }
}
