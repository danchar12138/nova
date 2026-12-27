import { BufferAttribute, BufferGeometry, collectTriangles, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, navigationSources, NavMesh, Object3D } from "nova";
import { expect, it } from "nova/test";

function floor() {
    return new BufferGeometry().setAttribute("position", new BufferAttribute(
        Float32Array.of(-4,0,-4, 4,0,-4, 4,0,4, -4,0,4), 3)).setIndex([0,2,1, 0,3,2]);
}

it("navigation sources preserve ancestors, active instances and mirrored winding", () => {
    const root = new Object3D(), tiles = new InstancedMesh(floor(), new MeshBasicMaterial(), 3);
    root.add(tiles);
    root.position.set(30, 1, 0);
    tiles.position.z = 3;
    tiles.count = 2;
    tiles.setMatrixAt(0, new Matrix4().makeTranslation(-10, 0, 0));
    tiles.setMatrixAt(1, new Matrix4().makeTranslation(10, 0, 0).multiply(new Matrix4().makeScale(-1, 1, 1)));
    const soup = collectTriangles([tiles]);
    expect(soup.vertices.slice(0,3)).toEqual([16,1,-1]);
    expect(soup.vertices.slice(12,15)).toEqual([44,1,-1]);
    expect(soup.indices).toEqual([0,2,1, 0,3,2, 4,5,6, 4,6,7]);
    const nav = NavMesh.build(soup);
    try {
        for (const x of [20,40]) expect(nav.nearest([x,1,3])?.[0]).toBeCloseTo(x);
        expect(nav.nearest([30,1,3])).toBe(null);
        const path = nav.findPath([20,1,3],[40,1,3]);
        expect(path.found && path.partial).toBe(true);
        expect(path.points.at(-1)![0]).toBeLessThan(25);
    } finally { nav.dispose(); }
});

it("navigation sources allow independent filtering, geometry and transform replacement", () => {
    const root = new Object3D(), mesh = new Mesh(floor()), hidden = new Object3D();
    root.add(mesh,hidden);
    hidden.add(new Mesh(floor()));
    hidden.userData.navigable = false;
    const sources = [...navigationSources([root])];
    expect(sources.length).toBe(1);
    const source = sources[0];
    expect(source.mesh).toBe(mesh);
    source.world.makeTranslation(20,0,0);
    source.geometry = floor().setIndex([0,2,1]);
    expect(collectTriangles(sources).indices).toEqual([0,2,1]);
    expect(collectTriangles([root]).vertices[0]).toBe(-4);
    const nav = NavMesh.fromObjects(sources);
    try {
        expect(nav.nearest([22,0,-2])?.[0]).toBeCloseTo(22);
        expect(nav.nearest([18,0,2],[.2,1,.2])).toBe(null);
        expect(nav.findPath([22,0,-2],[18,0,2],[.2,1,.2])).toEqual({found:false,partial:false,points:[],length:0});
        expect(nav.raycast([22,0,-2],[18,0,2]).hit).toBe(true);
        expect(()=>nav.raycast([18,0,2],[22,0,-2],[.2,1,.2])).toThrow("start");
    } finally { nav.dispose(); }
    source.geometry.setIndex([0,1,4]);
    expect(()=>collectTriangles([source,mesh])).toThrow("missing vertex");
    source.world.elements[12] = NaN;
    expect(()=>collectTriangles([source])).toThrow("finite float32");
});
