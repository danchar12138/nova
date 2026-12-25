import { BufferAttribute, DoubleSide, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, PlaneGeometry, Raycaster, Vector3 } from "nova";
import { expect, it } from "nova/test";

function compare(target: Mesh, x: number, y: number, dx = 0) {
    const ray = new Raycaster(new Vector3(x,y,3), new Vector3(dx,0,-1).normalize());
    const run = () => ray.intersectObject(target).map(h => [h.distance,h.faceIndex,h.instanceKey,h.barycentric,h.uv]);
    const hits = run(), tests = ray.triangleTests;
    ray.useTriangleBounds = false;
    expect(hits).toEqual(run());
    return { hits, tests, total: ray.triangleTests };
}

it("ray bounds > indexed and flat faces retain edge ties, last partial group and transformed instance identities", () => {
    const plane = new PlaneGeometry(2,2,33,37);
    for (const g of [plane,plane.toNonIndexed()]) {
        const mesh = new InstancedMesh(g,new MeshBasicMaterial({side:DoubleSide}),2);
        mesh.setInstanceKeys([91,73]);
        mesh.setMatrixAt(1,new Matrix4().makeTranslation(0,0,-1));
        const center = compare(mesh,0,0);
        expect(center.hits.map(h => h[0])).toEqual([3,3,4,4]);
        expect(center.hits.map(h => h[2])).toEqual([91,91,73,73]);
        expect(center.tests).toBeLessThan(center.total / 2);
        expect(center.total).toBe(2 * 2 * 33 * 37);
        expect(compare(mesh,0.993,-0.996).hits.length).toBe(2);
        mesh.rotation.y = 0.27; mesh.scale.set(-1.2,0.7,0.5);
        for (let i = -12; i <= 12; i++) compare(mesh,i/12,Math.sin(i)*0.6,0.05);
    }
});

it("ray bounds > refreshed after sparse position and index edits, replacement and changes to query roots", () => {
    const g = new PlaneGeometry(2,2,32,32), mesh = new Mesh(g,new MeshBasicMaterial({side:DoubleSide}));
    const x = 0.733, y = -0.61;
    expect(compare(mesh,x,y).hits.length).toBe(1);
    const p = g.attributes.position, idx = g.index!;
    const first = idx.array.slice(0,3);
    p.setXYZ(first[0],0.65,-0.7,1).setXYZ(first[1],0.85,-0.7,1).setXYZ(first[2],0.75,-0.5,1);
    p.markUpdated(0,Math.max(...first)+1);
    const moved = compare(mesh,x,y);
    expect(moved.hits[0]![0]).toBe(2);
    idx.array.set(first,384); idx.markUpdated(384,3);
    const edited = compare(mesh,x,y);
    expect(edited.hits.length).toBe(moved.hits.length+1);
    g.setAttribute("position",new BufferAttribute(new Float32Array(p.array).fill(0),3));
    expect(compare(mesh,x,y).hits.length).toBe(0);
    g.setAttribute("position",p);
    const ray = new Raycaster(new Vector3(x,y,3));
    expect(ray.intersectObjects([mesh,mesh]).length).toBe(edited.hits.length*2);
    expect(ray.triangleTests).toBe(edited.tests*2);
    ray.intersectObjects([]); expect(ray.triangleTests).toBe(0);
});
