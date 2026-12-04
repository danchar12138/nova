// Bounding volumes and rays: Box3, Sphere, Plane, Ray, Frustum.
import { Matrix4 } from "./matrix";
import { Vector3 } from "./vector";

/** An axis-aligned bounding box. An empty box has min = +Infinity and max = -Infinity. */
export class Box3 {
    constructor(public min = new Vector3(Infinity, Infinity, Infinity), public max = new Vector3(-Infinity, -Infinity, -Infinity)) {}
    set(min: Vector3, max: Vector3): this { this.min.copy(min); this.max.copy(max); return this; }
    copy(b: Box3): this { return this.set(b.min, b.max); }
    clone(): Box3 { return new Box3(this.min.clone(), this.max.clone()); }
    makeEmpty(): this { this.min.set(Infinity, Infinity, Infinity); this.max.set(-Infinity, -Infinity, -Infinity); return this; }
    isEmpty(): boolean { return this.max.x < this.min.x || this.max.y < this.min.y || this.max.z < this.min.z; }
    expandByPoint(p: Vector3): this { this.min.min(p); this.max.max(p); return this; }
    expandByScalar(s: number): this { this.min.addScalar(-s); this.max.addScalar(s); return this; }
    union(b: Box3): this { this.min.min(b.min); this.max.max(b.max); return this; }
    /** Bounds of a flat xyz position array. */
    setFromArray(positions: ArrayLike<number>): this {
        this.makeEmpty();
        const p = new Vector3();
        for (let i = 0; i + 2 < positions.length; i += 3) this.expandByPoint(p.set(positions[i], positions[i + 1], positions[i + 2]));
        return this;
    }
    getCenter(target = new Vector3()): Vector3 { return this.isEmpty() ? target.set(0, 0, 0) : target.addVectors(this.min, this.max).multiplyScalar(0.5); }
    getSize(target = new Vector3()): Vector3 { return this.isEmpty() ? target.set(0, 0, 0) : target.subVectors(this.max, this.min); }
    containsPoint(p: Vector3): boolean {
        return p.x >= this.min.x && p.x <= this.max.x && p.y >= this.min.y && p.y <= this.max.y && p.z >= this.min.z && p.z <= this.max.z;
    }
    intersectsBox(b: Box3): boolean {
        return !(b.max.x < this.min.x || b.min.x > this.max.x || b.max.y < this.min.y || b.min.y > this.max.y || b.max.z < this.min.z || b.min.z > this.max.z);
    }
    /** Bounds of this box after transforming its 8 corners by `m`. */
    applyMatrix4(m: Matrix4): this {
        if (this.isEmpty()) return this;
        const lo = this.min, hi = this.max, corners: Vector3[] = [];
        for (let i = 0; i < 8; i++) corners.push(new Vector3(i & 1 ? hi.x : lo.x, i & 2 ? hi.y : lo.y, i & 4 ? hi.z : lo.z).applyMatrix4(m));
        this.makeEmpty();
        for (const c of corners) this.expandByPoint(c);
        return this;
    }
    /** Ray hit distance, or null. */
    intersectRay(ray: Ray): number | null {
        let tmin = -Infinity, tmax = Infinity;
        for (const axis of ["x", "y", "z"] as const) {
            const inv = 1 / ray.direction[axis];
            let t0 = (this.min[axis] - ray.origin[axis]) * inv, t1 = (this.max[axis] - ray.origin[axis]) * inv;
            if (t0 > t1) [t0, t1] = [t1, t0];
            tmin = Math.max(tmin, t0);
            tmax = Math.min(tmax, t1);
        }
        if (tmax < Math.max(tmin, 0)) return null;
        return tmin >= 0 ? tmin : tmax;
    }
}

/** A bounding sphere. */
export class Sphere {
    constructor(public center = new Vector3(), public radius = -1) {}
    set(center: Vector3, radius: number): this { this.center.copy(center); this.radius = radius; return this; }
    copy(s: Sphere): this { return this.set(s.center, s.radius); }
    clone(): Sphere { return new Sphere(this.center.clone(), this.radius); }
    isEmpty(): boolean { return this.radius < 0; }
    setFromBox(box: Box3): this { box.getCenter(this.center); this.radius = box.getSize(new Vector3()).length() / 2; return this; }
    containsPoint(p: Vector3): boolean { return p.distanceToSquared(this.center) <= this.radius * this.radius; }
    intersectsSphere(s: Sphere): boolean { const r = this.radius + s.radius; return s.center.distanceToSquared(this.center) <= r * r; }
    applyMatrix4(m: Matrix4): this { this.center.applyMatrix4(m); this.radius *= m.getMaxScaleOnAxis(); return this; }
}

/** A plane `normal . p + constant = 0`. */
export class Plane {
    constructor(public normal = new Vector3(0, 1, 0), public constant = 0) {}
    set(normal: Vector3, constant: number): this { this.normal.copy(normal); this.constant = constant; return this; }
    copy(p: Plane): this { return this.set(p.normal, p.constant); }
    clone(): Plane { return new Plane(this.normal.clone(), this.constant); }
    setFromNormalAndCoplanarPoint(n: Vector3, p: Vector3): this { this.normal.copy(n); this.constant = -p.dot(n); return this; }
    normalize(): this { const l = this.normal.length(); this.normal.multiplyScalar(1 / l); this.constant /= l; return this; }
    distanceToPoint(p: Vector3): number { return this.normal.dot(p) + this.constant; }
}

/** A ray with a unit `direction`. */
export class Ray {
    constructor(public origin = new Vector3(), public direction = new Vector3(0, 0, -1)) {}
    set(origin: Vector3, direction: Vector3): this { this.origin.copy(origin); this.direction.copy(direction); return this; }
    clone(): Ray { return new Ray(this.origin.clone(), this.direction.clone()); }
    at(t: number, target = new Vector3()): Vector3 { return target.copy(this.direction).multiplyScalar(t).add(this.origin); }
    /** Distance to the plane, or null when parallel or behind the origin. */
    distanceToPlane(plane: Plane): number | null {
        const denom = plane.normal.dot(this.direction);
        if (denom === 0) return null;
        const t = -(this.origin.dot(plane.normal) + plane.constant) / denom;
        return t >= 0 ? t : null;
    }
    intersectBox(box: Box3): number | null { return box.intersectRay(this); }
    intersectSphere(s: Sphere): number | null {
        const oc = new Vector3().subVectors(s.center, this.origin);
        const tca = oc.dot(this.direction), d2 = oc.dot(oc) - tca * tca, r2 = s.radius * s.radius;
        if (d2 > r2) return null;
        const thc = Math.sqrt(r2 - d2), t0 = tca - thc, t1 = tca + thc;
        if (t1 < 0) return null;
        return t0 >= 0 ? t0 : t1;
    }
    applyMatrix4(m: Matrix4): this { this.origin.applyMatrix4(m); this.direction.transformDirection(m); return this; }
}

/** The six planes of a view frustum (normals point inward). */
export class Frustum {
    planes: Plane[] = Array.from({ length: 6 }, () => new Plane());

    /** From a view-projection matrix (any clip convention: planes are extracted from clip x, y and w, z). */
    setFromProjectionMatrix(m: Matrix4): this {
        const e = m.elements;
        const row = (i: number) => [e[i], e[4 + i], e[8 + i], e[12 + i]];
        const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
        const make = (a: number[], b: number[], sign: number, plane: Plane) => {
            const v = [0, 1, 2, 3].map((k) => b[k] + sign * a[k]);
            plane.normal.set(v[0], v[1], v[2]);
            plane.constant = v[3];
            plane.normalize();
        };
        make(r0, r3, 1, this.planes[0]);
        make(r0, r3, -1, this.planes[1]);
        make(r1, r3, 1, this.planes[2]);
        make(r1, r3, -1, this.planes[3]);
        make(r2, r3, 1, this.planes[4]);
        make(r2, r3, -1, this.planes[5]);
        return this;
    }
    intersectsSphere(s: Sphere): boolean {
        for (const p of this.planes) if (p.distanceToPoint(s.center) < -s.radius) return false;
        return true;
    }
    intersectsBox(b: Box3): boolean {
        const p = new Vector3();
        for (const plane of this.planes) {
            p.x = plane.normal.x > 0 ? b.max.x : b.min.x;
            p.y = plane.normal.y > 0 ? b.max.y : b.min.y;
            p.z = plane.normal.z > 0 ? b.max.z : b.min.z;
            if (plane.distanceToPoint(p) < 0) return false;
        }
        return true;
    }
}
