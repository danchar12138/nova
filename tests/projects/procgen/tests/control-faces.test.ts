import { BoxGeometry, PlaneGeometry, EditableMesh, extrude, lathe, loft, sweep, tube, SphereGeometry, BufferAttribute,
    BufferGeometry, subdivideGeometry, mergeGeometries, auditGeometry, Mesh, Physics, Raycaster, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

const square = [[-1,-1],[1,-1],[1,1],[-1,1]] as const;
const opening = [[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]] as const;
const cc = {scheme:"catmull-clark"} as const;
function corners(g: BufferGeometry) {
    return Array.from(g.index!.array,i => ["position","uv","normal"].flatMap(key => {
        const a = g.attributes[key];
        return Array.from(a.array.slice(a.itemSize*i,a.itemSize*(i+1)), x=>x===0?0:x);
    }));
}
function directions(g: BufferGeometry) {
    const p = g.attributes.position, support = new Array(8).fill(-Infinity);
    for (let i = 0; i < p.count; i++) for (let j = 0; j < 8; j++) {
        const r = (j&1 ? 1:-1)*p.getX(i)+(j&2 ? 1:-1)*p.getY(i)+(j&4 ? 1:-1)*p.getZ(i);
        support[j] = Math.max(support[j],r/Math.sqrt(3));
    }
    return Math.max(...support)-Math.min(...support);
}

describe("control faces",()=>{
    it("round trips oriented caps with holes, original draw diagonals and provenance through material splits",()=>{
        const solid = EditableMesh.extrude(square,1,{holes:[opening]});
        solid.setMaterial([0],9);
        const g = solid.toGeometry(), copy = g.clone();
        expect(copy.polygonTriangles!.length).toBe(10);
        copy.polygonTriangles![0] = 1;
        expect(g.polygonTriangles![0]).toBe(8);
        expect(EditableMesh.fromGeometry(g).faceCount).toBe(32);
        const joined = mergeGeometries([...solid.toMaterialGroups().values()],{sharedIds:true});
        for (const surface of [g,joined,extrude(square,1,{holes:[opening]})]) {
            const restored = EditableMesh.fromGeometry(surface,{polygons:true});
            expect(restored.faceCount).toBe(10);
            expect(corners(restored.toGeometry())).toEqual(corners(surface));
            const face = new Raycaster(new Vector3(0.7,0.27,4)).intersectObject(new Mesh(restored.toGeometry()))[0].faceId!;
            expect(restored.face(face).rings.map(r=>r.length)).toEqual([4,4]);
            if (surface !== g && surface !== joined) expect(restored.face(face).materialId).toBe(0);
            else expect(restored.face(face).materialId).toBe(9);
            expect(restored.extrudeFace(face,0.25).length).toBe(8);
            expect(restored.isClosed).toBe(true);
            expect(new Raycaster(new Vector3(0,0,4)).intersectObject(new Mesh(restored.toGeometry())).length).toBe(0);
        }
        expect(g.toNonIndexed().polygonTriangles).toBe(undefined);
        expect(g.clone().setIndex(g.index).polygonTriangles).toBe(undefined);
    });

    it("uses the containing source triangle when transferring non-affine polygon UVs across a cut",()=>{
        const box = new BoxGeometry(2,2,2);
        const uv = box.attributes.uv;
        // Front face has the original draw diagonal x=y. Set one vertex to 1 and the other three to zero.
        for (let i = 16; i < 20; i++) uv.array[2*i] = i === 19 ? 1 : 0;
        const a = EditableMesh.fromGeometry(box,{polygons:true});
        const b = EditableMesh.fromGeometry(new BoxGeometry(1,1,3),{polygons:true});
        const cut = a.boolean(b,"subtract").toGeometry();
        const attrs = cut.attributes;
        let checked = 0;
        for (let i = 0; i < cut.vertexCount; i++) if (attrs.sourceMesh.getX(i) === 0 && attrs.sourceFaceId.getX(i) === 4) {
            const x = attrs.position.getX(i), y = attrs.position.getY(i);
            expect(attrs.uv.getX(i)).toBeCloseTo(Math.max(0,(x-y)/2),6);
            checked++;
        }
        expect(checked >= 8).toBe(true);
    });

    it("reconstructs declared planar faces only and refuses broken groups and non-planar edits",()=>{
        const path = [[0,0,0],[0,0,2]] as const;
        for (const g of [new BoxGeometry(),sweep(square,path),tube(path,1,8),lathe([[0,0],[1,0],[1,1],[0,1]],8)]) {
            const edit = EditableMesh.fromGeometry(g,{polygons:true});
            expect(edit.faceCount).toBe(g.polygonTriangles!.length);
            expect(corners(edit.toGeometry())).toEqual(corners(g));
        }
        const folded = loft([[[0,0,0],[1,0,0]],[[0,1,0],[1,1,0.2]]],{closed:false});
        expect(()=>EditableMesh.fromGeometry(folded,{polygons:true,allowBoundary:true})).toThrow("non-planar");
        expect(subdivideGeometry(folded,cc).indexCount).toBe(24);
        for (const groups of [[1],[0,2],[3]]) {
            const g = new PlaneGeometry(); g.polygonTriangles = Uint32Array.from(groups);
            expect(()=>subdivideGeometry(g,cc)).toThrow("polygon");
        }
        const two = new PlaneGeometry().setIndex([0,2,1,0,2,3]); two.polygonTriangles = Uint32Array.of(2);
        expect(()=>subdivideGeometry(two,cc)).toThrow("reversed");
        expect(()=>subdivideGeometry(extrude(square,1,{holes:[opening]}),cc)).toThrow("holes");
    });

    it("partitions only selected caps and keeps the opening, walls and material through smoothing",()=>{
        const solid = EditableMesh.extrude(square,1,{holes:[opening]}).setMaterial([0],9);
        expect(()=>solid.triangulateFaces([0,100])).toThrow("unknown face");
        expect(solid.faceCount).toBe(10);
        const selected = solid.triangulateFaces([0,1]);
        expect(selected.length).toBe(16);
        expect(solid.faceCount).toBe(24);
        expect(solid.face(2).rings[0].length).toBe(4);
        for (const id of selected.slice(0,8)) {
            expect(solid.face(id).materialId).toBe(9);
            expect(solid.face(id).sourceFaceId).toBe(0);
        }
        const out = subdivideGeometry(solid.toGeometry(),{...cc,levels:2,creaseAngle:1});
        expect(EditableMesh.fromGeometry(out).isClosed).toBe(true);
        expect(JSON.stringify(auditGeometry(out).issues)).toBe("{}");
        const mesh = new Mesh(out);
        expect(new Raycaster(new Vector3(0,0,4)).intersectObject(mesh).length).toBe(0);
        expect(new Raycaster(new Vector3(0.7,0.27,4)).intersectObject(mesh)[0].materialId).toBe(9);
    });

    it("matches analytic face, edge and corner points and removes draw-diagonal bias",()=>{
        const box = new BoxGeometry(2,2,2), reversed = box.clone();
        for (let i = 0; i < 24; i+=4) reversed.index!.array.set([i,i+2,i+3,i,i+3,i+1],i/4*6);
        const first = subdivideGeometry(box,cc);
        expect(first.subdivisionStats.triangles).toBe(48);
        expect(new Set(first.attributes.vertexId.array).size).toBe(26);
        expect(first.polygonTriangles!.length).toBe(24);
        for (let i = 0; i < 24*3; i++) expect(Math.abs(first.attributes.position.array[i])).toBeCloseTo(5/9,6);
        for (let i = 24; i < 48; i++) expect(new Vector3().fromBufferAttribute(first.attributes.position,i).lengthSq()).toBeCloseTo(1.125,6);
        for (let i = 48; i < 54; i++) expect(new Vector3().fromBufferAttribute(first.attributes.position,i).lengthSq()).toBe(1);
        const opt = {...cc,levels:4};
        const surfaces = [box,reversed].map(g=>subdivideGeometry(g,opt));
        const signature = (g: BufferGeometry)=>Array.from({length:g.vertexCount},(_,i)=>["position","normal","uv"].flatMap(name=>{
            const a = g.attributes[name];
            return Array.from(a.array.slice(i*a.itemSize,(i+1)*a.itemSize),x=>Math.round(x*1e6));
        }).join(",")).sort();
        expect(signature(surfaces[0])).toEqual(signature(surfaces[1]));
        for (const g of surfaces) {
            expect(directions(g)).toBeCloseTo(0,7);
            expect(JSON.stringify(auditGeometry(g).issues)).toBe("{}");
            expect(EditableMesh.fromGeometry(g).isClosed).toBe(true);
        }
        expect(directions(subdivideGeometry(box,{scheme:"loop",levels:4})) > 0.05).toBe(true);
    });

    it("keeps pinning and custom channels across a budget boundary and exposes exact polygon costs",()=>{
        const g = new BoxGeometry(2,2,2);
        const opt = {...cc,levels:3,creaseAngle:Math.PI/2};
        const partial = subdivideGeometry(g,{...opt,maxTriangles:48});
        expect(partial.subdivisionStats.nextTriangles).toBe(192);
        expect(partial.subdivisionStats.creases.length).toBe(24);
        const resumed = subdivideGeometry(partial,{...cc,levels:2,creases:partial.subdivisionStats.creases});
        expect(corners(resumed)).toEqual(corners(subdivideGeometry(g,opt)));
        expect(resumed.subdivisionStats.creases.length).toBe(96);
        const world = new Physics({autoStep:false});
        try {
            world.addBody(EditableMesh.fromGeometry(resumed,{polygons:true}).toStaticMesh());
            expect(world.raycast([0.3,0.4,4],[0,0,-1],6)!.distance).toBeCloseTo(3,6);
        } finally { world.dispose(); }
        const plane = new PlaneGeometry().setAttribute("tag",new BufferAttribute(Uint8Array.of(1,2,3,4),1));
        const rules = {...cc,interpolate:{tag:(a:readonly number[])=>a}};
        expect(()=>subdivideGeometry(plane,rules)).toThrow("faceInterpolate");
        const out = subdivideGeometry(plane,{...rules,faceInterpolate:{tag:corners=>[corners.length]}});
        expect(out.attributes.tag.getX(8)).toBe(4);
        expect(out.attributes.position.getX(0)).toBe(-0.375);
        const tri = new BufferGeometry().setAttribute("position",new BufferAttribute(Float32Array.of(0,0,0,1,0,0,0,1,0),3));
        expect(subdivideGeometry(tri,{...cc,maxTriangles:5}).subdivisionStats.nextTriangles).toBe(6);
        expect(subdivideGeometry(tri,cc).subdivisionStats.triangles).toBe(6);
        expect(EditableMesh.fromGeometry(subdivideGeometry(new SphereGeometry(),cc)).isClosed).toBe(true);
    });
});
