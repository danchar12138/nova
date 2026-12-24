import { auditGeometry, BufferAttribute, BufferGeometry, EditableMesh, extrude, lathe, loft, Mesh, MeshBasicMaterial,
    OrthographicCamera, Physics, Raycaster, Renderer, Scene, sweep, tube, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

const square = [[-2,-2],[2,-2],[2,2],[-2,2]] as const;
const opening = [[-1,-1],[1,-1],[1,1],[-1,1]] as const;
const path = [[0,0,0],[0,0,2]] as const;
const down = (x: number, y: number) => new Raycaster(new Vector3(x,y,5));

function sameCorners(a: BufferGeometry, b: BufferGeometry): void {
    expect(a.indexCount).toBe(b.indexCount);
    for (const key of ["position", "normal", "uv"]) {
        const p = a.getAttribute(key)!, q = b.getAttribute(key)!;
        let differences = 0;
        for (let i = 0; i < a.indexCount; i++) {
            const x = a.index?.array[i] ?? i, y = b.index?.array[i] ?? i;
            for (let j = 0; j < p.itemSize; j++) if (p.array[p.itemSize*x+j] !== q.array[q.itemSize*y+j]) differences++;
        }
        expect(differences).toBe(0);
    }
}

function checkCollider(solid: EditableMesh): void {
    const {vertices, indices} = solid.toStaticMesh(), g = solid.toGeometry(), render = g.index!.array;
    const edges = new Set<string>();
    expect(indices.length).toBe(render.length);
    for (const [i,k] of indices.entries()) {
        const next = indices[i - i%3 + (i+1)%3];
        edges.add(`${k}:${next}`);
        expect(g.attributes.vertexId.getX(render[i])).toBe(k);
        for (let j = 0; j < 3; j++) expect(g.attributes.position.array[3*render[i]+j]).toBe(vertices[3*k+j]);
    }
    expect(edges.size).toBe(indices.length);
    for (const edge of edges) expect(edges.has(edge.split(":").reverse().join(":"))).toBe(true);
}

describe("editable surfaces", () => {
    it("imports split seams, poles, hard corners and caps without welding by position", () => {
        const rings = [0,1,2].map(z => square.map(([x,y]) => [x,y,z] as const));
        const loop = Array.from({length:24}, (_,i) => [3*Math.cos(i*Math.PI/12),3*Math.sin(i*Math.PI/12),0] as const);
        for (const g of [tube(path,1,16), sweep(square,path,{sharp:[0,2]}), lathe([[0,0],[1,0],[1,1],[0,1]],16,{sharp:[1,2]}),
            extrude(square,1,{holes:[opening]}), loft(rings,{caps:true,sharp:[0,1]}), tube(loop,0.25,8,{loop:true}).toNonIndexed()]) {
            const solid = EditableMesh.fromGeometry(g);
            expect(solid.vertexCount).toBe(new Set(g.attributes.vertexId.array).size);
            sameCorners(g,solid.toGeometry());
            checkCollider(solid);
        }
    });

    it("extrudes the picked annulus as one patch with no internal walls and consistent collision", () => {
        const g = extrude(square,1,{holes:[opening]}), solid = EditableMesh.fromGeometry(g);
        const ray = down(1.3,0.4), hit = ray.intersectObject(new Mesh(solid.toGeometry()))[0];
        const cap = solid.coplanarFaces(hit.faceId!);
        expect(cap.length).toBe(8);
        solid.setMaterial(cap,17);
        const walls = solid.extrudeRegion(cap,0.5);
        expect(walls.length).toBe(8);
        expect(solid.vertexCount).toBe(24);
        for (const id of walls) expect(solid.face(id).materialId).toBe(17);
        const groups = solid.toMaterialGroups();
        expect(groups.size).toBe(2);
        const raised = ray.intersectObject(new Mesh(groups.get(17)!))[0];
        expect(raised.materialId).toBe(17);
        expect(raised.faceId).toBe(hit.faceId);
        expect(raised.uv).toEqual(hit.uv);
        expect(raised.distance).toBeCloseTo(3.5);
        expect(raised.uv!.x).toBeCloseTo(1.3);
        expect(down(0,0).intersectObject(new Mesh(solid.toGeometry())).length).toBe(0);
        checkCollider(solid);
        const world = new Physics({autoStep:false});
        try {
            world.addBody(solid.toStaticMesh());
            expect(world.raycast([1.3,0.4,5],[0,0,-1],8)!.distance).toBeCloseTo(raised.distance);
            expect(world.sweepSphere([0,0,5],[0,0,-1],8,0.8)).toBe(null);
        } finally { world.dispose(); }
    });

    it("selects the same tilted cap from every triangle, including thin rim triangles", () => {
        const n = 64, solid = EditableMesh.fromGeometry(tube([[0,0,0],[2,3,4]],1,n));
        const start = solid.faceCount - (n - 2);
        for (let i = start; i < solid.faceCount; i++) {
            const cap = solid.coplanarFaces(i);
            expect(cap.length).toBe(n-2);
            expect(cap.every(id => id >= start)).toBe(true);
        }
        expect(solid.extrudeRegion(solid.coplanarFaces(solid.faceCount-1),0.1).length).toBe(n);
        checkCollider(solid);
        // A genuine shallow fold above float32 position uncertainty stays separate.
        const folded = extrude(square,1), p = folded.attributes.position;
        for (let i = 0; i < p.count; i++) if (p.getX(i) > 0 && p.getY(i) > 0 && p.getZ(i) > 0) p.setXYZ(i,2,2,1.00001);
        const edited = EditableMesh.fromGeometry(folded);
        expect(edited.coplanarFaces(edited.faceCount-1).length).toBe(1);
        expect(edited.coplanarFaces(edited.faceCount-1,0.0001).length).toBe(2);
    });

    it("keeps opposing surfaces as obstacles during region extrusion", () => {
        const solid = EditableMesh.extrude(square,1,{holes:[opening]});
        solid.insetFace(6,0.1);
        const triangulated = EditableMesh.fromGeometry(solid.toGeometry());
        const candidates = Array.from({length:triangulated.faceCount},(_,i) => i).filter(i => triangulated.face(i).sourceFaceId === 6);
        const before = triangulated.toStaticMesh();
        expect(() => triangulated.extrudeRegion(candidates,2.5)).toThrow("obstructed");
        expect(triangulated.toStaticMesh()).toEqual(before);
    });

    it("moves a shared interior pole once and invalidates connectivity after each edit", () => {
        const solid = EditableMesh.fromGeometry(lathe([[0,0],[1,0],[1,1],[0,1]],16,{sharp:[1,2]}));
        const seed = new Raycaster(new Vector3(0.21,3,0.14),new Vector3(0,-1,0)).intersectObject(new Mesh(solid.toGeometry()))[0].faceId!;
        const count = solid.vertexCount;
        for (let i = 1; i <= 2; i++) {
            const selection = solid.coplanarFaces(seed);
            expect(selection.length).toBe(16);
            const sides = solid.extrudeRegion(selection,0.125);
            expect(sides.length).toBe(16);
            expect(solid.vertexCount).toBe(count+i*16);
            for (const id of solid.face(seed).rings[0]) expect(solid.vertex(id).y).toBeCloseTo(1+i*0.125);
            expect(solid.coplanarFaces(sides[0]).includes(sides[0])).toBe(true);
            checkCollider(solid);
        }
    });

    it("transfers cut wall normals, project material and affine UVs through repeated booleans and edits", () => {
        const outer = EditableMesh.fromGeometry(extrude(square,1));
        const cutter = EditableMesh.fromGeometry(extrude(opening,2));
        cutter.setMaterial(Array.from({length:cutter.faceCount}, (_,i) => i), 9);
        const cut = outer.boolean(cutter,"subtract");
        const wall = new Raycaster(new Vector3(0,0.25,0.7),new Vector3(1,0,0));
        const inside = wall.intersectObject(new Mesh(cut.toGeometry()))[0];
        expect(inside.materialId).toBe(9);
        expect(inside.uv!.x).toBeCloseTo(3.25);
        expect(inside.uv!.y).toBeCloseTo(0.7);
        expect(cut.face(inside.faceId!).sourceMesh).toBe(1);
        const top = down(1.4,0.6).intersectObject(new Mesh(cut.toGeometry()))[0];
        expect(top.uv!.x).toBeCloseTo(1.4);
        expect(top.uv!.y).toBeCloseTo(0.6);
        expect(JSON.stringify(auditGeometry(cut.toGeometry()).issues)).toBe("{}");
        const smaller = EditableMesh.extrude(square.map(([x,y]) => [x*0.9,y*0.9]),2);
        const twice = cut.boolean(smaller,"intersect");
        const again = wall.intersectObject(new Mesh(twice.toGeometry()))[0];
        expect(again.materialId).toBe(9);
        expect(again.uv!.x).toBeCloseTo(3.25);
        expect(again.uv!.y).toBeCloseTo(0.7);
        const id = inside.faceId!, source = cut.face(id);
        cut.insetFace(id,0.01);
        expect(cut.face(id).sourceMesh).toBe(1);
        expect(cut.face(id).sourceFaceId).toBe(source.sourceFaceId);
        expect(cut.face(id).materialId).toBe(9);
        checkCollider(cut);
    });

    it("preserves both submitted material regions on the GPU after a local edit", async () => {
        const solid = EditableMesh.fromGeometry(sweep(square,path,{sharp:[0,1,2,3]}));
        const selected = down(1.25,0.2).intersectObject(new Mesh(solid.toGeometry()))[0].faceId!;
        solid.setMaterial([selected],7).extrudeFace(selected,0.125);
        const scene = new Scene(), camera = new OrthographicCamera(-2,2,2,-2,0.01,20);
        camera.position.set(0,0,6);
        for (const [slot,g] of solid.toMaterialGroups()) scene.add(new Mesh(g,new MeshBasicMaterial({color:slot ? 0xff0000 : 0x00ff00})));
        const renderer = new Renderer({width:128,height:128,upscaler:"off",present:false});
        try {
            renderer.render(scene,camera);
            const shot = await renderer.outputTexture.read(), bytes = new Uint8Array(shot.data);
            let red = 0, green = 0;
            for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
                const i = y*shot.rowPitch+x*4;
                if (bytes[i] > bytes[i+1]+32) red++;
                if (bytes[i+1] > bytes[i]+32) green++;
            }
            expect(red+green).toBe(128*128);
            expect(Math.abs(red-green)).toBe(128);
        } finally { renderer.dispose(); }
    });

    it("rejects ambiguous topology, lost channels and invalid edits without changing the input", () => {
        expect(() => EditableMesh.fromGeometry(tube(path,1,8,{caps:false}))).toThrow("open edge");
        const pinch = new BufferGeometry().setAttribute("position",new BufferAttribute(new Float32Array([
            0,0,0, 1,0,0, 0,1,0, 0,0,1, -1,0,0, 0,-1,0, 0,0,-1
        ]),3)).setIndex([0,2,1, 0,1,3, 0,3,2, 1,2,3, 0,4,5, 0,6,4, 0,5,6, 4,6,5]);
        expect(() => EditableMesh.fromGeometry(pinch)).toThrow("non-manifold vertex");
        const g = sweep(square,path), solid = EditableMesh.fromGeometry(g);
        g.attributes.vertexId.array[1] = g.attributes.vertexId.array[0];
        expect(() => EditableMesh.fromGeometry(g)).toThrow("conflicting positions");
        g.setAttribute("custom",new BufferAttribute(new Uint8Array(g.vertexCount-1),1));
        expect(() => EditableMesh.fromGeometry(g)).toThrow("custom");
        const before = solid.toStaticMesh();
        expect(() => solid.setMaterial([0,-1],4)).toThrow("unknown face");
        expect(solid.face(0).materialId).toBe(0);
        expect(() => solid.extrudeRegion([0,0],1)).toThrow("distinct");
        expect(() => solid.extrudeRegion([0,2],1)).toThrow("coplanar");
        expect(() => solid.extrudeRegion([0,1],1e-8)).toThrow("float32");
        expect(solid.toStaticMesh()).toEqual(before);
    });

    it("picks micrometre detail and transforms tilted normals under nonuniform scale", () => {
        const tiny = EditableMesh.extrude(opening.map(([x,y]) => [x*1e-7,y*1e-7]),1e-7);
        expect(down(0,0).intersectObject(new Mesh(tiny.toGeometry()))[0].faceId).toBe(0);
        const g = new BufferGeometry().setAttribute("position",new BufferAttribute(new Float32Array([-1,-1,-1,1,-1,1,0,1,0]),3));
        const mesh = new Mesh(g);
        mesh.scale.set(2,1,0.5);
        const hit = down(0,0).intersectObject(mesh)[0];
        expect(hit.face.normal.distanceTo(new Vector3(-0.25,0,1).normalize())).toBeCloseTo(0,6);
    });
});
