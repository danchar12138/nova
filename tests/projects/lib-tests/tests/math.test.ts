// nova/math: the properties the renderer and the Three.js-compatible API rely on.
import { Box3, Color, Euler, Frustum, Matrix4, Quaternion, Ray, Sphere, Vector3 } from "nova/math";
import { describe, expect, it } from "nova/test";

const near = (a: number, b: number, eps = 1e-5) => expect(Math.abs(a - b)).toBeLessThan(eps);
const nearV = (a: Vector3, b: Vector3, eps = 1e-5) => { near(a.x, b.x, eps); near(a.y, b.y, eps); near(a.z, b.z, eps); };

describe("Matrix4", () => {
    it("compose and decompose round-trip", () => {
        const p = new Vector3(1, 2, 3), q = new Quaternion().setFromEuler(new Euler(0.3, -0.5, 1.1)), s = new Vector3(2, 3, 0.5);
        const m = new Matrix4().compose(p, q, s);
        const p2 = new Vector3(), q2 = new Quaternion(), s2 = new Vector3();
        m.decompose(p2, q2, s2);
        nearV(p2, p); nearV(s2, s);
        near(Math.abs(q.dot(q2)), 1);
    });
    it("invert gives the identity", () => {
        const m = new Matrix4().compose(new Vector3(4, -1, 2), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.7), new Vector3(2, 2, 2));
        const i = new Matrix4().multiplyMatrices(m, m.clone().invert());
        for (let k = 0; k < 16; k++) near(i.elements[k], k % 5 === 0 ? 1 : 0);
    });
    it("is column-major and translates points", () => {
        const m = new Matrix4().makeTranslation(1, 2, 3);
        expect(m.elements.slice(12, 15)).toEqual([1, 2, 3]);
        nearV(new Vector3(1, 1, 1).applyMatrix4(m), new Vector3(2, 3, 4));
    });
    it("infinite reverse-Z projection maps near to 1 and far to 0", () => {
        const proj = new Matrix4().makePerspectiveInfiniteReverseZ(Math.PI / 2, 1, 0.1);
        const at = (z: number) => { const v = new Vector3(0, 0, -z).applyMatrix4(proj); return v.z; };
        near(at(0.1), 1);
        near(at(1), 0.1);
        expect(at(1e6)).toBeLessThan(1e-6);
    });
});

describe("Quaternion and Euler", () => {
    it("rotates +X to +Y around Z", () => {
        const q = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
        nearV(new Vector3(1, 0, 0).applyQuaternion(q), new Vector3(0, 1, 0));
    });
    it("Euler and quaternion agree for every order", () => {
        for (const order of ["XYZ", "YXZ", "ZXY", "ZYX", "YZX", "XZY"] as const) {
            const e = new Euler(0.4, -0.7, 0.9, order);
            const back = new Euler().setFromQuaternion(new Quaternion().setFromEuler(e), order);
            near(back.x, e.x); near(back.y, e.y); near(back.z, e.z);
        }
    });
    it("slerp ends match", () => {
        const a = new Quaternion(), b = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 1);
        near(a.clone().slerp(b, 1).angleTo(b), 0, 1e-6);
        near(a.clone().slerp(b, 0.5).angleTo(a), 0.5, 1e-6);
    });
});

describe("Color", () => {
    it("converts sRGB hex to linear and back", () => {
        const c = new Color(0xff8000);
        near(c.r, 1); near(c.g, 0.2158605, 1e-4); near(c.b, 0);
        expect(c.getHex()).toBe(0xff8000);
        expect(new Color("#f80").getHex()).toBe(0xff8800);
    });
    it("keeps HDR values above 1", () => { expect(new Color(5, 2, 1).r).toBe(5); });
});

describe("shapes", () => {
    it("Box3 transforms and ray-tests", () => {
        const box = new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1));
        const moved = box.clone().applyMatrix4(new Matrix4().makeTranslation(10, 0, 0));
        near(moved.min.x, 9);
        near(box.intersectRay(new Ray(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))!, 4);
        expect(box.intersectRay(new Ray(new Vector3(5, 5, 5), new Vector3(0, 0, -1)))).toBe(null);
    });
    it("parallel rays include box boundaries without turning a miss into NaN", () => {
        const box = new Box3(new Vector3(-1,-1,-1), new Vector3(1,1,1));
        const ray = new Ray(new Vector3(1,1,5), new Vector3(-0,0,-1));
        expect(ray.intersectBox(box)).toBe(4);
        ray.origin.set(1,2,5);
        expect(ray.intersectBox(box)).toBe(null);
        ray.origin.set(1,0,0);
        expect(ray.intersectBox(box)).toBe(1);
        expect(ray.intersectBox(new Box3())).toBe(null);
        ray.direction.set(0,0,0);
        expect(ray.intersectBox(box)).toBe(null);
    });
    it("Frustum culls with the reverse-Z projection", () => {
        const view = new Matrix4(), proj = new Matrix4().makePerspectiveInfiniteReverseZ(Math.PI / 2, 1, 0.1);
        const f = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(proj, view));
        expect(f.intersectsSphere(new Sphere(new Vector3(0, 0, -5), 1))).toBe(true);
        expect(f.intersectsSphere(new Sphere(new Vector3(0, 0, 5), 1))).toBe(false);
        expect(f.intersectsSphere(new Sphere(new Vector3(50, 0, -5), 1))).toBe(false);
        expect(f.intersectsBox(new Box3(new Vector3(-1, -1, -20), new Vector3(1, 1, -10)))).toBe(true);
    });
});
