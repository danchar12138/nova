// Raycaster (Three.js API): picks meshes with a ray. Triangles are tested exactly (Moller-Trumbore) after a bounding sphere test.
import { Matrix3, Matrix4, Ray, Vector2, Vector3 } from "../math";
import { surfaceAttribute, type SurfacePoint } from "./surface";
import type { Camera } from "./camera";
import { PerspectiveCamera } from "./camera";
import { BackSide, DoubleSide } from "./material";
import { InstancedMesh, Mesh } from "./mesh";
import type { Object3D } from "./object3d";

/** One world-space hit of {@link Raycaster.intersectObject}. Use {@link surfaceAttribute} for additional channels. */
export interface Intersection extends SurfacePoint {
    /** Distance from the ray origin along the ray. */
    distance: number;
    object: Mesh;
    /** Editable polygon and project material IDs when the triangle has uniform faceId/materialId attributes. */
    faceId?: number;
    /** Project-defined material slot, independent of GPU packing. */
    materialId?: number;
    uv: { x: number; y: number } | null;
    /** Current array slot in an InstancedMesh. */
    instanceId?: number;
    /** Stable identity from {@link InstancedMesh.setInstanceKeys}, or instanceId for fixed slots. */
    instanceKey?: number;
}

/** Casts a ray (射线) from `origin` and `direction`, or from a camera through a point and returns the meshes it hits, nearest first, between `near` and `far`. */
export class Raycaster {
    ray: Ray;
    near: number;
    far: number;
    constructor(origin = new Vector3(), direction = new Vector3(0, 0, -1), near = 0, far = Infinity) {
        this.ray = new Ray(origin, direction);
        this.near = near;
        this.far = far;
    }
    set(origin: Vector3, direction: Vector3): void { this.ray.set(origin, direction); }
    /** `coords` are normalized device coordinates: x and y in -1..1, y up. */
    setFromCamera(coords: Vector2 | { x: number; y: number }, camera: Camera): void {
        camera.updateWorldMatrix(true, false);
        if (camera instanceof PerspectiveCamera) {
            this.ray.origin.setFromMatrixPosition(camera.matrixWorld);
            const inv = new Matrix4().copy(camera.projectionMatrixInverse);
            // Reverse-Z projection: the near plane is at clip z = 1.
            this.ray.direction.set(coords.x, coords.y, 1).applyMatrix4(inv);
            this.ray.direction.transformDirection(camera.matrixWorld);
        } else {
            const p = new Vector3(coords.x, coords.y, 1).applyMatrix4(camera.projectionMatrixInverse).applyMatrix4(camera.matrixWorld);
            this.ray.origin.copy(p);
            this.ray.direction.set(0, 0, -1).transformDirection(camera.matrixWorld);
        }
    }
    /** Returns nearest first. Each {@link Intersection} is a {@link SurfacePoint} for reading
     * UVs, weights and custom channels with {@link surfaceAttribute}. GPU-only meshes have no CPU triangles.
     * Use the geometry from {@link Renderer.readPose} or {@link DeformedGeometry.readPose} in a Mesh. */
    intersectObject(object: Object3D, recursive = true, target: Intersection[] = []): Intersection[] {
        object.updateWorldMatrix(true, false);
        if (object instanceof Mesh && object.visible) this.testMesh(object, target);
        if (recursive) for (const child of object.children) this.intersectObject(child, true, target);
        target.sort((a, b) => a.distance - b.distance);
        return target;
    }
    intersectObjects(objects: Object3D[], recursive = true, target: Intersection[] = []): Intersection[] {
        for (const o of objects) this.intersectObject(o, recursive, target);
        target.sort((a, b) => a.distance - b.distance);
        return target;
    }

    private testMesh(mesh: Mesh, out: Intersection[]): void {
        const instanced = mesh instanceof InstancedMesh ? mesh : null;
        const count = instanced ? instanced.count : 1;
        const local = new Matrix4(), world = new Matrix4(), inverse = new Matrix4();
        const localRay = new Ray();
        const sphere = mesh.geometry.boundingSphere ?? mesh.geometry.computeBoundingSphere();
        for (let i = 0; i < count; i++) {
            if (instanced) world.multiplyMatrices(mesh.matrixWorld, local.fromArray(instanced.instanceMatrix, i * 16));
            else world.copy(mesh.matrixWorld);
            inverse.copy(world).invert();
            localRay.origin.copy(this.ray.origin).applyMatrix4(inverse);
            localRay.direction.copy(this.ray.direction).transformDirection(inverse);
            if (localRay.intersectSphere(sphere) === null) continue;
            this.testTriangles(mesh, world, localRay, i, instanced !== null, out);
        }
    }

    private testTriangles(mesh: Mesh, world: Matrix4, localRay: Ray, instanceId: number, instanced: boolean, out: Intersection[]): void {
        const geometry = mesh.geometry;
        const pos = geometry.getAttribute("position");
        if (!pos) return;
        const uv = geometry.getAttribute("uv");
        const faceIds = geometry.getAttribute("faceId"), materials = geometry.getAttribute("materialId");
        const normalMatrix = new Matrix3().getNormalMatrix(world);
        const index = geometry.index;
        const triCount = (index ? index.count : pos.count) / 3;
        const side = mesh.material.side;
        const a = new Vector3(), b = new Vector3(), c = new Vector3(), e1 = new Vector3(), e2 = new Vector3(), p = new Vector3(), t = new Vector3(), q = new Vector3();
        const o = localRay.origin, d = localRay.direction;
        for (let f = 0; f < triCount; f++) {
            const i0 = index ? index.array[f * 3] : f * 3, i1 = index ? index.array[f * 3 + 1] : f * 3 + 1, i2 = index ? index.array[f * 3 + 2] : f * 3 + 2;
            a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
            e1.subVectors(b, a); e2.subVectors(c, a);
            p.crossVectors(d, e2);
            const det = e1.dot(p);
            if (Math.abs(det) <= Number.EPSILON * 8 * Math.sqrt(e1.lengthSq() * e2.lengthSq())) continue;
            if (side !== DoubleSide && ((side === BackSide) ? det > 0 : det < 0)) continue;   // det > 0 when the ray hits the counter-clockwise (front) side
            const inv = 1 / det;
            t.subVectors(o, a);
            const u = t.dot(p) * inv;
            if (u < 0 || u > 1) continue;
            q.crossVectors(t, e1);
            const v = d.dot(q) * inv;
            if (v < 0 || u + v > 1) continue;
            const tLocal = e2.dot(q) * inv;
            if (tLocal < 0) continue;
            const hitLocal = new Vector3().copy(o).addScaledVector(d, tLocal);
            const point = hitLocal.clone().applyMatrix4(world);
            const distance = point.distanceTo(this.ray.origin);
            if (distance < this.near || distance > this.far) continue;
            const normal = new Vector3().crossVectors(e1, e2).applyMatrix3(normalMatrix).normalize();
            const hit: Intersection = { distance, point, object: mesh, faceIndex: f, face: { a: i0, b: i1, c: i2, normal }, uv: null,
                geometry, geometryVersion: geometry.version, barycentric: [1 - u - v, u, v] };
            if (uv) {
                const [x, y] = surfaceAttribute(hit, "uv", "linear");
                hit.uv = { x, y };
            }
            if (faceIds && faceIds.getX(i0) === faceIds.getX(i1) && faceIds.getX(i0) === faceIds.getX(i2)) hit.faceId = faceIds.getX(i0);
            if (materials && materials.getX(i0) === materials.getX(i1) && materials.getX(i0) === materials.getX(i2)) hit.materialId = materials.getX(i0);
            if (instanced) {
                hit.instanceId = instanceId;
                hit.instanceKey = (mesh as InstancedMesh).instanceKeyAt(instanceId);
            }
            out.push(hit);
        }
    }
}
