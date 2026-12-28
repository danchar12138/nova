// Mesh, InstancedMesh.
import { InstanceOrder, checkCount } from "./instance-order";
import { NovaError } from "../errors";
import { Box3, Color, Matrix4, Sphere } from "../math";
import { BufferGeometry } from "./geometry";
import { Material, MeshStandardMaterial, SlangMaterial } from "./material";
import { Object3D } from "./object3d";

/** Ground material at a mesh's known point of contact. */
export interface GroundContact {
    /** Vertical width of the transition above the ground in meters. */
    readonly depth: number;
    /** Project-supplied contact color in linear RGB. */
    readonly color: Color;
    /** Ground plane elevation in world meters. With no explicit elevation, use the instance pivot. */
    readonly groundY?: number;
    /** A vertical offset from the reference elevation in meters; use it when the instance sinks slightly into the ground. */
    readonly offset?: number;
}

/** A mesh (网格) draws geometry with a material. Use {@link EditableMesh} for topology edits. */
export class Mesh extends Object3D {
    readonly isMesh = true;
    geometry: BufferGeometry;
    material: Material;
    /**
     * Blend from the supplied ground color to the base color over the specified depth. Disabled when null.
     *
     * @example
     * prop.groundContact = { depth: 0.12, groundY: terrain.heightAt(x, z), color: contactColor };
     */
    groundContact: GroundContact | null = null;
    /** The mesh is traced by the ray tracing modes (hybrid, pt) but not drawn by the raster passes and not in shadow maps. */
    rayOnly = false;
    private traceOverride?: boolean;
    /** Include in playable ray tracing. Defaults to true except for forward-only SlangMaterial.
     * Setting true requires a ray surface. Set undefined to follow the material again. Reference always traces visible non-proxies.
     * @example
     * mesh.traced = false; // visible in the forward pass, skipped by playable rays
     */
    get traced(): boolean {
        return this.traceOverride ?? (!(this.material instanceof SlangMaterial) || !!this.material.raySurface);
    }
    set traced(value: boolean | undefined) { this.traceOverride = value; }
    /**
     * The mesh is a coarse stand-in for something else in the ray tracing structure (foliage proxies, the levels of detail of a `VirtualMesh`; always together with
     * `rayOnly`). The reference path tracer traces the real thing and leaves stand-ins out.
     */
    rayProxy = false;
    /** Automatically tighten playable ray triangles around a static RGBA8 alpha mask. Keeps original
     * raster geometry, primitive IDs and attributes. Disable to compare full geometry or avoid the
     * extra 60 bytes per triangle. Position and pose changes refit on the GPU. UV, index or mask edits
     * rebuild the bounds. Triangles outside the transformed unit tile stay intact.
     * Ray traversal order and edge rounding can differ. Sparse indexed edits cache 8 CPU bytes per 64 vertices.
     * Check {@link Renderer.sceneSnapshot}, {@link GraphicsSnapshot.rayCutoutBytes} and {@link GraphicsSnapshot.rayCutoutUpdatedTriangles}.
     * @effect 减少植被和透明裁剪面片的无效光追相交。蒙皮与变形跟随当前姿态，压缩贴图或无法界定的输入使用原几何。 */
    trimRayCutouts = true;
    /**
     * For an untraced shadow caster (`traced = false`): its shadow in the ray traced sun comes from a ray proxy that is in the structure, so the shadow map
     * supplement does not draw it again (the shadow maps of the raster and path modes without ray traced sun shadows still do). Set by `Vegetation`.
     */
    shadowFromProxy = false;
    /**
     * Rays (every ray of the ray traced features) skip the back faces of this mesh: it is a closed, opaque stand-in whose surface differs a little from the
     * surface that was drawn (`VirtualMesh` stand-ins). A ray that starts on the drawn surface below the stand-in's surface then leaves through the
     * back of the stand-in without hitting it, instead of shadowing the surface with it. Never set it on transmissive or single triangle meshes.
     */
    rayCullBack = false;

    constructor(geometry: BufferGeometry = new BufferGeometry(), material: Material = new MeshStandardMaterial()) {
        super();
        this.type = "Mesh";
        this.geometry = geometry;
        this.material = material;
    }
    /** Bounding box of the geometry transformed to world space. */
    getWorldBounds(target = new Box3()): Box3 {
        this.updateWorldMatrix(true, false);
        return target.copy(this.geometry.boundingBox ?? this.geometry.computeBoundingBox()).applyMatrix4(this.matrixWorld);
    }
    getWorldSphere(target = new Sphere()): Sphere {
        this.updateWorldMatrix(true, false);
        return target.copy(this.geometry.boundingSphere ?? this.geometry.computeBoundingSphere()).applyMatrix4(this.matrixWorld);
    }
    copy(source: Mesh, recursive = true): this {
        super.copy(source, recursive);
        this.geometry = source.geometry;
        this.material = source.material;
        this.groundContact = source.groundContact;
        this.traceOverride = source.traceOverride;
        this.rayOnly = source.rayOnly;
        this.rayProxy = source.rayProxy;
        this.trimRayCutouts = source.trimRayCutouts;
        this.shadowFromProxy = source.shadowFromProxy;
        this.rayCullBack = source.rayCullBack;
        return this;
    }
}

/** `count` copies of one geometry/material with per-instance matrices (`setMatrixAt`). */
export class InstancedMesh extends Mesh {
    readonly isInstancedMesh = true;
    /** Column-major matrices, 16 floats per instance. */
    instanceMatrix: Float32Array;
    private activeCount = 0;
    /** @internal Immutable until the next key publication. */
    instanceOrder?: InstanceOrder;
    /** Number of active matrices. Cannot exceed capacity or the last published key list. */
    get count(): number { return this.activeCount; }
    set count(value: number) {
        checkCount(value, Math.min(this.instanceMatrix.length/16, this.instanceOrder?.keys.length ?? Infinity));
        this.activeCount = value;
    }
    /** Publish stable instance keys (实例重排、压缩、运动矢量) and all current matrices in one call. Sets count to keys.length.
     * Keys must be unique uint32 values in this mesh. Pass null to return to slot identity, keeping count.
     * Reordering, compacting or replacing objects requires a new publication. Ordinary matrix edits keep the keys.
     * A new key or mode change starts without history. Copies keys and builds a lookup in O(count) time and space.
     * Each view retains its last order. See {@link InstancedMesh.instanceKeyAt}, {@link Renderer.inspectPixel} and {@link Raycaster}.
     * @example mesh.instanceMatrix.set(transforms); mesh.setInstanceKeys([42, 7]); // two active instances
     */
    setInstanceKeys(keys: ArrayLike<number> | null): this {
        const order = keys === null ? undefined : new InstanceOrder(keys,this.instanceMatrix.length/16);
        this.instanceOrder = order;
        if (order) this.count = order.keys.length;
        this.allUpdated = true;
        this.instanceMatrixNeedsUpdate = true;
        return this;
    }
    /** Current key at an active slot. Defaults to the slot index. Slang reads InstanceData.instanceKey. */
    instanceKeyAt(index: number): number {
        return InstanceOrder.at(this.instanceOrder,this.count,index);
    }
    /** Published matrix revision. Each renderer tracks its own last read. */
    instanceVersion = 1;

    constructor(geometry: BufferGeometry, material: Material, count: number) {
        super(geometry, material);
        this.type = "InstancedMesh";
        checkCount(count, 0xffffffff);
        this.instanceMatrix = new Float32Array(count * 16);
        this.count = count;
        const identity = new Matrix4();
        for (let i = 0; i < count; i++) this.instanceMatrix.set(identity.elements, i * 16);
    }
    /** Set and publish one matrix. No additional range or update flag is needed. Identity follows the slot by default.
     * Use {@link InstancedMesh.setInstanceKeys} for moving or compacted lists.
     * Each renderer keeps the previous world matrix per instance (64 CPU bytes). For bulk array edits
     * use {@link InstancedMesh.addUpdateRange} and instanceMatrixNeedsUpdate.
     * @example mesh.setMatrixAt(i, transform);
     */
    setMatrixAt(index: number, matrix: Matrix4): void {
        this.addUpdateRange(index);
        this.instanceMatrix.set(matrix.elements, index * 16);
        this.instanceMatrixNeedsUpdate = true;
    }
    getMatrixAt(index: number, target = new Matrix4()): Matrix4 { return target.fromArray(this.instanceMatrix, index * 16); }

    // Keep the last consumed sparse batch for other renderers. A view that misses an entire batch
    // falls back to a full read. Storage is bounded by the instance capacity, independent of view count.
    private base = 1;
    private lastBase = 1;
    private last: number[] = [];
    private pending: number[] = [];
    private rangeAdded = false;
    private updated?: Uint8Array;
    /** @internal Full refresh requested by the producer. */
    allUpdated = true;

    /** @internal Indices changed since this view's revision. Null requests a full refresh. */
    changesSince(version: number): readonly number[] | null {
        if (this.allUpdated || version < this.lastBase) return null;
        if (version === this.base) return this.pending;
        if (this.pending.length === 0) return this.last;
        // A delayed view can span two sparse batches. Avoid packing the same index twice, which
        // would incorrectly replace its previous world transform with the current one.
        return this.last.filter(i => !this.updated![i]).concat(this.pending);
    }

    /** For direct instanceMatrix edits, mark zero-based ranges before setting instanceMatrixNeedsUpdate=true once.
     * Views can share the last sparse batch. Older views refresh in full. No ranges means full update. {@link InstancedMesh.setMatrixAt} publishes its own changes.
     * NV-GEOMETRY-0001 rejects noninteger and out-of-capacity ranges. Empty ranges are allowed.
     */
    addUpdateRange(start: number, count = 1): void {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count < 0 || start < 0 || start + count > this.instanceMatrix.length / 16)
            throw new NovaError("NV-GEOMETRY-0001", `instance range ${start}+${count} exceeds capacity ${this.instanceMatrix.length / 16}`);
        if (!this.updated || this.updated.length < this.instanceMatrix.length / 16) {
            const flags = new Uint8Array(this.instanceMatrix.length / 16);
            if (this.updated) flags.set(this.updated);
            this.updated = flags;
        }
        this.rangeAdded ||= count > 0;
        const end = start + count;
        for (let i = start; i < end; i++) {
            if (!this.updated[i]) { this.updated[i] = 1; this.pending.push(i); }
        }
    }

    /** @internal Called by the renderer after it has read the changes. */
    clearUpdates(): void {
        if (!this.allUpdated && this.pending.length === 0) return;
        for (const i of this.pending) this.updated![i] = 0;
        const spare = this.last;
        this.last = this.pending;
        this.pending = spare;
        spare.length = 0;
        this.lastBase = this.allUpdated ? this.instanceVersion : this.base;
        this.base = this.instanceVersion;
        this.rangeAdded = this.allUpdated = false;
    }
    set instanceMatrixNeedsUpdate(v: boolean) {
        if (!v) return;
        this.instanceVersion++;
        if (!this.rangeAdded) this.allUpdated = true;
        this.rangeAdded = false;
    }
}
