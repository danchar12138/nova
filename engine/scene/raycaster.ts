// Raycaster (Three.js API): picks meshes with a ray. Triangles are tested exactly (Moller-Trumbore) after a bounding sphere test.
import { Matrix3, Matrix4, Ray, Vector2, Vector3 } from "../math";
import { surfaceAttribute, type SurfacePoint } from "./surface";
import type { BufferGeometry } from "./geometry";
import type { Camera } from "./camera";
import { PerspectiveCamera } from "./camera";
import { BackSide, DoubleSide } from "./material";
import { InstancedMesh, Mesh } from "./mesh";
import type { Object3D } from "./object3d";
import { faceTree, prepareBounds, prepareTree, releaseBounds } from "./ray-bounds";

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

/** Casts a ray (射线) from `origin` and `direction`, or from a camera through a point and returns the meshes it hits, nearest first, between `near` and `far`.
 * @effect 沿相机指向鼠标位置的射线拾取物体，排在最前的是最近的命中。Pick objects under the mouse pointer, nearest hit first.
 */
export class Raycaster {
    /** Group 512+ CPU triangles on first use. Compact adjacent groups for spatially coherent flat XYZ,
     * Morton order otherwise. Shared per geometry across rays and instances.
     * Positions refit without regrouping. Sparse index edits allocate 4 bytes per face on first use and refit
     * reconnected groups on subsequent position edits. Rebuilds when more than 1/16 of groups (rounded up)
     * have changed, on full index replacement or expired edit history. Disable for one-off scans or constant rebuilds.
     * Source order and equal-distance ties are preserved. See {@link Raycaster.prepareScene}. */
    useTriangleBounds = true;
    /** Local tree boxes visited by the last intersectObject(s), including misses. */
    boundsTests = 0;
    /** Faces in refreshed leaves during the last intersectObject(s), including newly built trees. */
    refitTriangles = 0;
    /** Spatial indices built during the last intersectObject(s). */
    indexBuilds = 0;
    /** Prepare the mesh sphere and local picking tree outside an interactive frame. Returns retained tree bytes
     * (typed arrays only, excluding the geometry, its sphere cache and temporary storage). Zero below 512 CPU triangles.
     * With rebuild=true regroup the current pose. Compare triangleTests before and after, especially for folds.
     * Synchronous O(faces + vertices) build. Use {@link Raycaster.prepareScene} for incremental preparation.
     * @example const bytes = Raycaster.prepareBounds(mesh.geometry); */
    static prepareBounds(geometry: BufferGeometry, rebuild = false): number {
        if (rebuild) releaseBounds(geometry);
        return prepareBounds(geometry);
    }
    /** Prepare CPU picking including hidden meshes. By default each next() prepares one distinct geometry.
     * Set trianglesPerBatch to split large builds across calls (positive integer rounded up to 64 faces).
     * Each pass processes batches, keeping a global order. Dirty large trees rebuild instead of refitting.
     * Batch size limits work per pass. Allocation, garbage collection and scene traversal can still exceed a time budget.
     * Only phase="ready" reports retained tree bytes. Edits, competing builds or release during a build
     * yield "invalidated" and skip that geometry. Retry or pick on demand (synchronous). Calling return()
     * drops unfinished work, keeping completed trees until {@link Raycaster.releaseBounds}.
     * @example
     * const work = Raycaster.prepareScene(scene, 65536);
     * // Call during loading until it returns true. A single step can overrun the deadline.
     * function advance(milliseconds: number) {
     *     const end = performance.now() + milliseconds;
     *     do {
     *         const step = work.next();
     *         if (step.done) return true;
     *         if (step.value.phase === "invalidated") console.log(step.value.geometry.id);
     *     } while (performance.now() < end);
     *     return false;
     * }
     */
    static *prepareScene(root: Object3D, trianglesPerBatch?: number): Generator<{
        geometry: BufferGeometry; bytes: number;
        phase: "sphere" | "blocks" | "pack" | "keys" | "sort" | "links" | "bounds" | "ready" | "invalidated";
    }, void> {
        if (trianglesPerBatch !== undefined && (!Number.isSafeInteger(trianglesPerBatch) || trianglesPerBatch < 1))
            throw new RangeError("Raycaster.prepareScene needs a positive integer trianglesPerBatch");
        const seen = new WeakSet<BufferGeometry>(), pending = [root];
        while (pending.length) {
            const object = pending.pop()!;
            for (let i = object.children.length - 1; i >= 0; i--) pending.push(object.children[i]);
            if (!(object instanceof Mesh) || seen.has(object.geometry)) continue;
            const geometry = object.geometry;
            seen.add(geometry);
            yield* prepareTree(geometry, trianglesPerBatch ?? Infinity);
        }
    }
    /** Drop the shared picking tree. A later query with useTriangleBounds enabled builds on demand. */
    static releaseBounds(geometry: BufferGeometry): void { releaseBounds(geometry); }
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
    /** Build a picking ray (鼠标点选场景物体) from normalized device coordinates x,y in -1..1, y up. Then call {@link Raycaster.intersectObject} for hits. */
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
     * Project vertex shaders do not move CPU triangles. See {@link Renderer.inspectDepth} for screen-space picks.
     * Large meshes cache local bounds per triangle group. Publish position or index edits with
     * {@link BufferAttribute.markUpdated} or needsUpdate. Replacing attributes refreshes bounds automatically.
     * For repeated GPU poses keep one mesh and replace just its position stream from
     * {@link DeformedGeometry.readPosePositions} with matching vertex order. For a standalone snapshot
     * use the geometry from {@link Renderer.readPose} or {@link DeformedGeometry.readPose} in a Mesh. */
    intersectObject(object: Object3D, recursive = true, target: Intersection[] = []): Intersection[] {
        this.triangleTests = this.boundsTests = this.refitTriangles = this.indexBuilds = 0;
        this.visit(object, recursive, target);
        return target.sort((a, b) => a.distance - b.distance);
    }
    intersectObjects(objects: Object3D[], recursive = true, target: Intersection[] = []): Intersection[] {
        this.triangleTests = this.boundsTests = this.refitTriangles = this.indexBuilds = 0;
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
        const tree = this.useTriangleBounds ? faceTree(geometry, pos, triCount, this) : null;
        const groups: number[] = [], firstHit = out.length;
        if (tree) this.boundsTests += tree.query(localRay, groups);
        else groups.push(0);
        for (const start of groups) {
            const end = tree ? Math.min(start + tree.groupSize, triCount) : triCount;
            this.triangleTests += end - start;
            for (let slot = start; slot < end; slot++) {
                const f = tree?.order ? tree.order[slot] : slot;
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
        // Restore only this instance's source order before the stable distance sort across all roots.
        if (tree?.order && out.length > firstHit + 1) {
            const hits = out.splice(firstHit).sort((a, b) => a.faceIndex - b.faceIndex);
            for (const hit of hits) out.push(hit);
        }
    }
}
