// Raycaster (Three.js API): picks meshes with a ray. Triangles are tested exactly (Moller-Trumbore) after a bounding sphere test.
import { Box3, Matrix3, Matrix4, Ray, Vector2, Vector3 } from "../math";
import { surfaceAttribute, type SurfacePoint } from "./surface";
import type { BufferAttribute, BufferGeometry } from "./geometry";
import type { Camera } from "./camera";
import { PerspectiveCamera } from "./camera";
import { BackSide, DoubleSide } from "./material";
import { InstancedMesh, Mesh } from "./mesh";
import type { Object3D } from "./object3d";

// Group consecutive triangles without reordering faces. Store bounds only, never a previous pose or its arrays.
const facesPerBox = 128;
const triangleBounds = new WeakMap<BufferGeometry, { version: number; boxes: Box3[] }>();

function faceBoxes(g: BufferGeometry, position: BufferAttribute, count: number): Box3[] | null {
    if (count < 4 * facesPerBox) return null;
    const previous = triangleBounds.get(g);
    if (previous?.version === g.version) return previous.boxes;
    const boxes = previous?.boxes ?? [], indices = g.index?.array, xyz = position.array, stride = position.itemSize;
    boxes.length = Math.ceil(count / facesPerBox);
    for (let block = 0; block < boxes.length; block++) {
        const first = block * facesPerBox * 3, end = Math.min(first + facesPerBox * 3, count * 3);
        let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
        for (let i = first; i < end; i++) {
            const j = (indices ? indices[i] : i) * stride;
            const x = xyz[j], y = xyz[j + 1], z = xyz[j + 2];
            x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
            x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
        }
        const box = boxes[block] ??= new Box3();
        box.min.set(x0, y0, z0); box.max.set(x1, y1, z1);
        box.expandByScalar(16 * Number.EPSILON * Math.max(1, -x0, -y0, -z0, x1, y1, z1));
    }
    triangleBounds.set(g, { version: g.version, boxes });
    return boxes;
}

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

/** Casts a ray (灏勭嚎) from `origin` and `direction`, or from a camera through a point and returns the meshes it hits, nearest first, between `near` and `far`. */
export class Raycaster {
    /** Skip groups of adjacent faces missed by the local ray. Disable to scan all faces after the sphere test,
     * e.g. for widely scattered triangle order. No vertex or face reordering. */
    useTriangleBounds = true;
    /** Exact triangle tests in the last intersectObject(s) call, summed across children and instances. */
    triangleTests = 0;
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
     * Large meshes cache local bounds per triangle group. Publish position or index edits with
     * {@link BufferAttribute.markUpdated} or needsUpdate. Replacing attributes refreshes bounds automatically.
     * Use the geometry from {@link Renderer.readPose} or {@link DeformedGeometry.readPose} in a Mesh. */
    intersectObject(object: Object3D, recursive = true, target: Intersection[] = []): Intersection[] {
        this.triangleTests = 0;
        this.visit(object, recursive, target);
        return target.sort((a, b) => a.distance - b.distance);
    }
    intersectObjects(objects: Object3D[], recursive = true, target: Intersection[] = []): Intersection[] {
        this.triangleTests = 0;
        for (const object of objects) this.visit(object, recursive, target);
        return target.sort((a, b) => a.distance - b.distance);
    }

    private visit(object: Object3D, recursive: boolean, target: Intersection[]): void {
        object.updateWorldMatrix(true, false);
        if (object instanceof Mesh && object.visible) this.testMesh(object, target);
        if (recursive) for (const child of object.children) this.visit(child, true, target);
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
        const triCount = Math.floor((index ? index.count : pos.count) / 3);
        const side = mesh.material.side;
        const xyz = pos.array, stride = pos.itemSize;
        const o = localRay.origin, d = localRay.direction;
        const boxes = this.useTriangleBounds ? faceBoxes(geometry, pos, triCount) : null;
        this.triangleTests += triCount;
        for (let f = 0; f < triCount; f++) {
            if (boxes && f % facesPerBox === 0 && boxes[f / facesPerBox].intersectRay(localRay) === null) {
                this.triangleTests -= Math.min(facesPerBox, triCount - f);
                f += facesPerBox - 1;
                continue;
            }
            const i0 = index ? index.array[f * 3] : f * 3, i1 = index ? index.array[f * 3 + 1] : f * 3 + 1, i2 = index ? index.array[f * 3 + 2] : f * 3 + 2;
            // Moller-Trumbore in local space. Keep edge and barycentric arithmetic scalar until a hit.
            const a = i0 * stride, b = i1 * stride, c = i2 * stride;
            const ax = xyz[a], ay = xyz[a + 1], az = xyz[a + 2];
            const bx = xyz[b] - ax, by = xyz[b + 1] - ay, bz = xyz[b + 2] - az;
            const cx = xyz[c] - ax, cy = xyz[c + 1] - ay, cz = xyz[c + 2] - az;
            const px = d.y * cz - d.z * cy, py = d.z * cx - d.x * cz, pz = d.x * cy - d.y * cx;
            const det = bx * px + by * py + bz * pz;
            if (Math.abs(det) <= Number.EPSILON * 8 * Math.sqrt((bx*bx + by*by + bz*bz) * (cx*cx + cy*cy + cz*cz))) continue;
            if (side !== DoubleSide && (side === BackSide ? det > 0 : det < 0)) continue;
            const inv = 1 / det, tx = o.x - ax, ty = o.y - ay, tz = o.z - az;
            const u = (tx * px + ty * py + tz * pz) * inv;
            if (u < 0 || u > 1) continue;
            const qx = ty * bz - tz * by, qy = tz * bx - tx * bz, qz = tx * by - ty * bx;
            const v = (d.x * qx + d.y * qy + d.z * qz) * inv;
            if (v < 0 || u + v > 1) continue;
            const tLocal = (cx * qx + cy * qy + cz * qz) * inv;
            if (tLocal < 0) continue;
            const hitLocal = new Vector3().copy(o).addScaledVector(d, tLocal);
            const point = hitLocal.clone().applyMatrix4(world);
            const distance = point.distanceTo(this.ray.origin);
            if (distance < this.near || distance > this.far) continue;
            const normal = new Vector3(by * cz - bz * cy, bz * cx - bx * cz, bx * cy - by * cx).applyMatrix3(normalMatrix).normalize();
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
