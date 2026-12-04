// Mesh, InstancedMesh.
import { Box3, Matrix4, Sphere } from "../math";
import { BufferGeometry } from "./geometry";
import { Material, MeshStandardMaterial } from "./material";
import { Object3D } from "./object3d";

/** A geometry drawn with a material. */
export class Mesh extends Object3D {
    readonly isMesh = true;
    geometry: BufferGeometry;
    material: Material;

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
    set instanceMatrixNeedsUpdate(v: boolean) { if (v) this.instanceVersion++; }
}
