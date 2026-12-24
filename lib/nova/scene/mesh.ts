// Mesh, InstancedMesh.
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

/** A geometry drawn with a material. */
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
    /** How many instances are drawn (<= the constructor's count). */
    count: number;
    /** Incremented by setting `instanceMatrixNeedsUpdate = true`. */
    instanceVersion = 1;

    constructor(geometry: BufferGeometry, material: Material, count: number) {
        super(geometry, material);
        this.type = "InstancedMesh";
        this.count = count;
        this.instanceMatrix = new Float32Array(count * 16);
        const identity = new Matrix4();
        for (let i = 0; i < count; i++) this.setMatrixAt(i, identity);
    }
    setMatrixAt(index: number, matrix: Matrix4): void { this.instanceMatrix.set(matrix.elements, index * 16); }
    getMatrixAt(index: number, target = new Matrix4()): Matrix4 { return target.fromArray(this.instanceMatrix, index * 16); }

    /** @internal Per-instance "changed" flags (see `addUpdateRange`); null until the first range is added. */
    updated: Uint8Array | null = null;
    /** @internal Number of flagged instances; 0 together with `allUpdated` means every instance counts as changed. */
    updatedCount = 0;
    /** @internal True when the whole matrix array has to be read again. */
    allUpdated = true;

    /**
     * Tells the renderer that only instances `start .. start + count - 1` changed since the last frame (as in Three.js). Call it
     * for every instance you wrote, then set `instanceMatrixNeedsUpdate = true`. Without any range the renderer reads all the
     * matrices again, which for 50,000 instances costs several milliseconds per frame; with ranges it reads only the changed ones.
     */
    addUpdateRange(start: number, count = 1): void {
        if (!this.updated || this.updated.length < this.instanceMatrix.length / 16) this.updated = new Uint8Array(this.instanceMatrix.length / 16);
        const end = Math.min(start + count, this.updated.length);
        for (let i = Math.max(0, start); i < end; i++) {
            if (!this.updated[i]) { this.updated[i] = 1; this.updatedCount++; }
        }
    }

    /** @internal Called by the renderer after it has read the changes. */
    clearUpdates(): void {
        if (this.updatedCount > 0) this.updated!.fill(0);
        this.updatedCount = 0;
        this.allUpdated = false;
    }
    set instanceMatrixNeedsUpdate(v: boolean) {
        if (!v) return;
        this.instanceVersion++;
        if (this.updatedCount === 0) this.allUpdated = true;
    }
}
