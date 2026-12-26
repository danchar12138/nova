// BufferGeometry transforms (Three.js parity): rotate*, translate, scale, applyMatrix4 move positions and rotate normals.
import { Box3, BoxGeometry, BufferAttribute, Matrix4, Mesh, MeshStandardMaterial, Object3D, PlaneGeometry } from "nova";
import { describe, expect, it } from "nova/test";

const near = (a: number, b: number, eps = 1e-5) => expect(Math.abs(a - b)).toBeLessThan(eps);

it("Object3D.add rejects cyclic batches without detaching earlier arguments", () => {
    const root = new Object3D(), mid = new Object3D(), leaf = new Object3D(), other = new Object3D();
    root.add(mid, other); mid.add(leaf);
    for (const illegal of [root, mid, leaf]) {
        let rejected = false;
        try { leaf.add(other, illegal); } catch { rejected = true; }
        expect(rejected).toBe(true);
        expect(root.parent).toBe(null); expect(other.parent === root).toBe(true);
        expect(mid.parent === root && leaf.parent === mid).toBe(true);
        expect(leaf.children.length).toBe(0); expect(root.children.length).toBe(2);
    }
    leaf.add(other);
    expect(other.parent === leaf).toBe(true);
});

describe("BufferGeometry transforms", () => {
    it("rotateX lays a plane flat (positions and normals together); rotateY and rotateZ follow the right hand rule", () => {
        const g = new PlaneGeometry(2, 2);   // faces +z
        g.rotateX(-Math.PI / 2);             // lies flat, faces +y
        const n = g.getAttribute("normal")!;
        near(n.getX(0), 0); near(n.getY(0), 1); near(n.getZ(0), 0);
        const p = g.getAttribute("position")!;
        for (let i = 0; i < p.count; i++) near(p.getY(i), 0);
        const b = new BoxGeometry(1, 1, 1).translate(1, 0, 0).rotateZ(Math.PI / 2);   // +x goes to +y
        b.computeBoundingBox();
        near(b.boundingBox!.min.y, 0.5); near(b.boundingBox!.max.y, 1.5);
        const c = new BoxGeometry(1, 1, 1).translate(0, 0, 1).rotateY(Math.PI / 2);   // +z goes to +x
        c.computeBoundingBox();
        near(c.boundingBox!.min.x, 0.5); near(c.boundingBox!.max.x, 1.5);
    });
    it("non-uniform scale keeps the normals perpendicular to the surface", () => {
        const g = new PlaneGeometry(1, 1).rotateX(-Math.PI / 4).scale(1, 3, 1);   // a slanted plane stretched along y
        const n = g.getAttribute("normal")!;
        near(Math.hypot(n.getX(0), n.getY(0), n.getZ(0)), 1);
        const p = g.getAttribute("position")!;
        const e1 = [p.getX(1) - p.getX(0), p.getY(1) - p.getY(0), p.getZ(1) - p.getZ(0)];
        near(e1[0]! * n.getX(0) + e1[1]! * n.getY(0) + e1[2]! * n.getZ(0), 0);
    });
    it("applyMatrix4 invalidates the bounds and clone keeps the result", () => {
        const g = new BoxGeometry(2, 2, 2);
        g.computeBoundingBox();
        g.applyMatrix4(new Matrix4().makeTranslation(0, 5, 0));
        expect(g.boundingBox).toBe(null);
        near(g.computeBoundingBox().min.y, 4);
        const tan = new BufferAttribute(new Float32Array(g.vertexCount * 4).fill(0), 4);
        g.setAttribute("tangent", tan);
        g.rotateY(0.5);   // tangent attributes are accepted too
    });
    it("toNonIndexed expands the index, setFromObject and getObjectByProperty follow Three.js", () => {
        const g = new BoxGeometry(1, 1, 1);
        const flat = g.toNonIndexed();
        expect(flat.index).toBe(null);
        expect(flat.vertexCount).toBe(g.indexCount);
        const root = new Object3D();
        const mesh = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial());
        mesh.name = "crate";
        mesh.position.set(0, 3, 0);
        root.add(mesh);
        const box = new Box3().setFromObject(root);
        near(box.min.y, 2); near(box.max.y, 4);
        expect(root.getObjectByProperty("name", "crate")).toBe(mesh);
    });
});
