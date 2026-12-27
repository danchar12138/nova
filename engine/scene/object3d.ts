// Object3D and the scene-graph containers: Object3D, Group, Scene. Property and method names follow Three.js.
import { Euler, Matrix3, Matrix4, Quaternion, Vector3 } from "../math";

let nextObjectId = 1;
const scratchBefore = new Float64Array(16);

/** Base class of everything in the scene graph: a node with a local transform, a parent and children. */
export class Object3D {
    readonly isObject3D = true;
    /** Process-unique id (increases with creation order). */
    readonly id = nextObjectId++;
    name = "";
    type = "Object3D";
    parent: Object3D | null = null;
    children: Object3D[] = [];
    /** Local position in meters.
     * @effect 改变相对父节点的坐标来移动物体或镜头，逐帧往复偏移可产生震动。Offset an object or camera relative to its parent. Alternating offsets can produce camera shake.
     */
    readonly position = new Vector3();
    /** Local rotation as Euler angles (radians); kept in sync with `quaternion`. */
    readonly rotation = new Euler();
    readonly quaternion = new Quaternion();
    readonly scale = new Vector3(1, 1, 1);
    /** The direction used by `lookAt`; +Y by default. */
    readonly up = new Vector3(0, 1, 0);
    readonly matrix = new Matrix4();
    readonly matrixWorld = new Matrix4();
    /** Rebuild `matrix` from position/quaternion/scale on every update (default). Set false to drive `matrix` directly. */
    matrixAutoUpdate = true;
    matrixWorldNeedsUpdate = false;
    visible = true;
    castShadow = false;
    /** Receive direct sun shadows in the playable modes (default false). */
    receiveShadow = false;
    /**
     * Receive shadows from point, spot and rectangular lights on opaque primary surfaces (default true).
     * Independent of `receiveShadow` (sun), `castShadow` and secondary visibility. Requires `renderer.rayTracedShadows`.
     * @example
     * const mesh = new Mesh(new PlaneGeometry(2, 2), new MeshPhysicalMaterial());
     * mesh.receiveLocalShadow = false;
     */
    receiveLocalShadow = true;
    /** Free-form data for the game; not read by the engine. */
    userData: Record<string, unknown> = {};
    /** Incremented whenever the world matrix is recomputed to a different value; used for GPU-scene updates. */
    worldVersion = 0;
    /** Position, rotation and scale as of the last matrix compose (slot 9 = 1 once valid); used to skip recomposing static objects. */
    private readonly composed = new Float64Array(11);
    /** Tags that `scene.query` can search for. */
    tags: string[] = [];

    constructor() {
        // Keep rotation and quaternion in sync; the flag stops the two callbacks from calling each other forever.
        let syncing = false;
        const sync = (apply: () => void) => () => {
            if (syncing) return;
            syncing = true;
            try { apply(); } finally { syncing = false; }
        };
        this.rotation._onChange = sync(() => this.quaternion.setFromEuler(this.rotation));
        this.quaternion._onChange = sync(() => this.rotation.setFromQuaternion(this.quaternion));
    }

    /** Reparent objects. Validate the entire batch before detaching any existing child.
     *
     * @effect 物体挂到新的父物体下后，会跟着它一起移动、旋转和缩放。Once attached to a new parent, the object moves, turns and scales with it.
     */
    add(...objects: Object3D[]): this {
        for (let parent: Object3D | null = this; parent; parent = parent.parent) {
            if (objects.includes(parent)) throw new Error("Object3D.add: cannot add self or an ancestor");
        }
        for (const object of objects) {
            object.removeFromParent();
            object.parent = this;
            object.matrixWorldNeedsUpdate = true;
            this.children.push(object);
        }
        return this;
    }
    remove(...objects: Object3D[]): this {
        for (const object of objects) {
            const i = this.children.indexOf(object);
            if (i >= 0) { object.parent = null; object.matrixWorldNeedsUpdate = true; this.children.splice(i, 1); }
        }
        return this;
    }
    removeFromParent(): this { this.parent?.remove(this); return this; }
    clear(): this { return this.remove(...this.children); }

    /** Calls `callback` for this object and every descendant (depth first). */
    traverse(callback: (object: Object3D) => void): void {
        callback(this);
        for (const child of this.children) child.traverse(callback);
    }
    traverseVisible(callback: (object: Object3D) => void): void {
        if (!this.visible) return;
        callback(this);
        for (const child of this.children) child.traverseVisible(callback);
    }
    getObjectByName(name: string): Object3D | undefined {
        if (this.name === name) return this;
        for (const child of this.children) {
            const found = child.getObjectByName(name);
            if (found) return found;
        }
        return undefined;
    }
    /**
     * First object (this one included, depth first) whose property `name` equals `value`.
     *
     * @example
     * const boss = scene.getObjectByProperty("userData", bossData);
     */
    getObjectByProperty(name: string, value: unknown): Object3D | undefined {
        if ((this as unknown as Record<string, unknown>)[name] === value) return this;
        for (const child of this.children) {
            const found = child.getObjectByProperty(name, value);
            if (found) return found;
        }
        return undefined;
    }
    getObjectById(id: number): Object3D | undefined {
        if (this.id === id) return this;
        for (const child of this.children) {
            const found = child.getObjectById(id);
            if (found) return found;
        }
        return undefined;
    }

    /** Rotates around the local axis (unit vector) by `angle` radians. */
    rotateOnAxis(axis: Vector3, angle: number): this {
        this.quaternion.multiply(new Quaternion().setFromAxisAngle(axis, angle));
        return this;
    }
    rotateX(angle: number): this { return this.rotateOnAxis(new Vector3(1, 0, 0), angle); }
    rotateY(angle: number): this { return this.rotateOnAxis(new Vector3(0, 1, 0), angle); }
    rotateZ(angle: number): this { return this.rotateOnAxis(new Vector3(0, 0, 1), angle); }
    translateOnAxis(axis: Vector3, distance: number): this {
        this.position.add(axis.clone().applyQuaternion(this.quaternion).multiplyScalar(distance));
        return this;
    }
    translateX(d: number): this { return this.translateOnAxis(new Vector3(1, 0, 0), d); }
    translateY(d: number): this { return this.translateOnAxis(new Vector3(0, 1, 0), d); }
    translateZ(d: number): this { return this.translateOnAxis(new Vector3(0, 0, 1), d); }

    /** Converts a local point to world space (updates world matrices first). */
    localToWorld(v: Vector3): Vector3 {
        this.updateWorldMatrix(true, false);
        return v.applyMatrix4(this.matrixWorld);
    }
    worldToLocal(v: Vector3): Vector3 {
        this.updateWorldMatrix(true, false);
        return v.applyMatrix4(new Matrix4().copy(this.matrixWorld).invert());
    }
    getWorldPosition(target = new Vector3()): Vector3 {
        this.updateWorldMatrix(true, false);
        return target.setFromMatrixPosition(this.matrixWorld);
    }
    getWorldQuaternion(target = new Quaternion()): Quaternion {
        this.updateWorldMatrix(true, false);
        this.matrixWorld.decompose(new Vector3(), target, new Vector3());
        return target;
    }
    getWorldScale(target = new Vector3()): Vector3 {
        this.updateWorldMatrix(true, false);
        this.matrixWorld.decompose(new Vector3(), new Quaternion(), target);
        return target;
    }
    /** World-space direction of the local -Z axis (the way cameras and lights face). */
    getWorldDirection(target = new Vector3()): Vector3 {
        this.updateWorldMatrix(true, false);
        const e = this.matrixWorld.elements;
        return target.set(-e[8], -e[9], -e[10]).normalize();
    }

    /** Turns the object to face a world point: cameras and lights aim -Z at it, other objects aim +Z at it (as in Three.js).
     *
     * @effect 物体会原地转向指定位置，镜头也能这样对准目标。An object turns in place to face the chosen point, and a camera can aim at it the same way.
     */
    lookAt(x: number | Vector3, y = 0, z = 0): this {
        const target = typeof x === "number" ? new Vector3(x, y, z) : x.clone();
        this.updateWorldMatrix(true, false);
        const position = new Vector3().setFromMatrixPosition(this.matrixWorld);
        const m = new Matrix4();
        const faceNegativeZ = (this as unknown as { isCamera?: boolean }).isCamera || (this as unknown as { isLight?: boolean }).isLight;
        if (faceNegativeZ) m.lookAt(position, target, this.up);
        else m.lookAt(target, position, this.up);
        this.quaternion.setFromRotationMatrix(m);
        if (this.parent) {
            const parentQ = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(this.parent.matrixWorld));
            this.quaternion.premultiply(parentQ.invert());
        }
        return this;
    }

    updateMatrix(): void {
        // Static objects (position, rotation and scale unchanged since the last compose) keep their matrices: no recompose, no world update.
        const p = this.position, q = this.quaternion, s = this.scale, c = this.composed;
        if (c[9] === 1 && c[0] === p.x && c[1] === p.y && c[2] === p.z && c[3] === q.x && c[4] === q.y && c[5] === q.z && c[6] === q.w && c[7] === s.x && c[8] === s.y && c[10] === s.z) return;
        c[0] = p.x; c[1] = p.y; c[2] = p.z; c[3] = q.x; c[4] = q.y; c[5] = q.z; c[6] = q.w; c[7] = s.x; c[8] = s.y; c[10] = s.z; c[9] = 1;
        this.matrix.compose(p, q, s);
        this.matrixWorldNeedsUpdate = true;
    }
    // Queries and render traversal must publish the same version. Otherwise an attachment query can
    // consume a transform before the renderer sees it, leaving the GPU instance at the previous pose.
    private recomputeWorld(): void {
        const e = this.matrixWorld.elements;
        for (let i = 0; i < 16; i++) scratchBefore[i] = e[i];
        if (this.parent) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix);
        else this.matrixWorld.copy(this.matrix);
        for (let i = 0; i < 16; i++) if (scratchBefore[i] !== e[i]) {
            this.worldVersion++;
            this.matrixWorldNeedsUpdate = true; // keep propagation to unqueried children pending
            break;
        }
    }
    /** Recomputes `matrixWorld` for this subtree; `force` recomputes even unchanged nodes. */
    updateMatrixWorld(force = false): void {
        if (this.matrixAutoUpdate) this.updateMatrix();
        if (this.matrixWorldNeedsUpdate || force) {
            this.recomputeWorld();
            this.matrixWorldNeedsUpdate = false;
            force = true;
        }
        for (const child of this.children) child.updateMatrixWorld(force);
    }
    updateWorldMatrix(updateParents: boolean, updateChildren: boolean): void {
        if (updateParents && this.parent) this.parent.updateWorldMatrix(true, false);
        if (this.matrixAutoUpdate) this.updateMatrix();
        this.recomputeWorld();
        if (updateChildren) for (const child of this.children) child.updateWorldMatrix(false, true);
    }

    copy(source: Object3D, recursive = true): this {
        this.name = source.name;
        this.position.copy(source.position);
        this.quaternion.copy(source.quaternion);
        this.scale.copy(source.scale);
        this.up.copy(source.up);
        this.visible = source.visible;
        this.castShadow = source.castShadow;
        this.receiveShadow = source.receiveShadow;
        this.receiveLocalShadow = source.receiveLocalShadow;
        this.userData = JSON.parse(JSON.stringify(source.userData));
        if (recursive) for (const child of source.children) this.add(child.clone(true));
        return this;
    }
    clone(recursive = true): this {
        return new (this.constructor as new () => this)().copy(this, recursive);
    }

    /** Upper-left 3x3 of the world matrix, inverse-transposed (for transforming normals). */
    getNormalMatrix(target = new Matrix3()): Matrix3 { return target.getNormalMatrix(this.matrixWorld); }
}

/** A container for grouping objects. */
export class Group extends Object3D {
    readonly isGroup = true;
    constructor() {
        super();
        this.type = "Group";
    }
}

/** The root of a scene graph, plus scene-wide environment settings. */
export class Scene extends Object3D {
    readonly isScene = true;
    /** Scene background color (背景色、背景颜色). Null uses the environment if enabled, otherwise black. See {@link Scene.backgroundEnvironment}.
     * @effect 用纯色填满物体背后的背景，环境贴图可覆盖此颜色。Fill the background with a solid color unless overridden by the environment.
     */
    background: import("../math").Color | null = null;
    /** Image-based lighting source, set from an equirectangular HDR `Texture`. */
    environment: import("./texture").Texture | null = null;
    /** Intensity multiplier of `environment` lighting. */
    environmentIntensity = 1;
    /** Rotation of the environment around +Y, radians. */
    environmentRotation = 0;
    /** Show the environment map as the background (环境贴图背景), overriding {@link Scene.background} when a map is bound.
     *
     * @effect 场景已有环境贴图时，开启后能在物体背后看到环绕四周的景色。With an environment map assigned, enabling this shows the surrounding panorama behind the objects.
     */
    backgroundEnvironment = false;
    constructor() {
        super();
        this.type = "Scene";
    }
}
