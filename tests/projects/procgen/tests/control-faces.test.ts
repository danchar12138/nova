import { BoxGeometry, PlaneGeometry, EditableMesh, extrude, triangulate, lathe, loft, sweep, tube, SphereGeometry, BufferAttribute,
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

    it("keeps generated annular diagonals local across scales, winding and opposing caps",()=>{
        for (const scale of [1e-5,1,1e5]) {
            const circle = (r:number)=>Array.from({length:64},(_,i)=>{
                const t = i*Math.PI/32;
                return [scale*r*Math.cos(t),scale*r*Math.sin(t)] as const;
            });
            const outer = circle(2), hole = circle(1).reverse(), points = outer.concat(hole);
            const triangles = triangulate(outer,[hole]);
            expect(triangles.length).toBe(128*3);
            let area = 0, smallest = Infinity;
            for (let i = 0; i < triangles.length; i+=3) for (let j = 0; j < 3; j++) {
                const [x,y] = points[triangles[i+j]], [a,b] = points[triangles[i+(j+1)%3]], [c,d] = points[triangles[i+(j+2)%3]];
                const cross = (a-x)*(d-y)-(b-y)*(c-x);
                if (!j) area += cross/2;
                smallest = Math.min(smallest,Math.atan2(cross,(a-x)*(c-x)+(b-y)*(d-y)));
            }
            expect(area/(scale*scale)).toBeCloseTo(96*Math.sin(Math.PI/32),8);
            expect(smallest).toBeGreaterThan(5*Math.PI/180);
            const edit = EditableMesh.extrude(outer,scale,{holes:[hole]});
            const parts = edit.partitionFaces([0,1]);
            expect(parts.length).toBe(128);
            expect(parts.every(f=>edit.face(f).rings[0].length===4)).toBe(true);
            expect(edit.isClosed).toBe(true);
        }
    });

    it("partitions holes without resampling or changing any draw triangles, including split seams",()=>{
        const g = EditableMesh.extrude(square,1,{holes:[opening]}).setMaterial([0],7).toGeometry().computeTangents();
        g.setAttribute("stamp",new BufferAttribute(Uint32Array.from({length:g.vertexCount},(_,k)=>0xffffffff-k),1));
        const edit = EditableMesh.fromGeometry(g,{polygons:true});
        function signature(mesh: BufferGeometry) {
            const values = Array.from(mesh.index!.array,i=>["position","normal","uv","stamp","tangent","materialId","sourceFaceId","sourceMesh"].flatMap(name=>{
                const a = mesh.attributes[name];
                return Array.from(a.array.subarray(i*a.itemSize,(i+1)*a.itemSize));
            }));
            return Array.from({length:values.length/3},(_,i)=>JSON.stringify(values.slice(3*i,3*i+3))).sort();
        }
        expect(()=>edit.partitionFaces([0,99])).toThrow("unknown face");
        expect(edit.faceCount).toBe(10);
        const top = edit.partitionFaces([0,0]);
        expect(top).toEqual([0,10,11,12]);
        expect(edit.face(1).rings.length).toBe(2);
        for (const id of top) {
            expect(edit.face(id).rings[0].length).toBe(4);
            expect(edit.face(id).sourceFaceId).toBe(0);
        }
        expect(edit.partitionFaces(top)).toEqual(top);
        expect(edit.partitionFaces([1]).length).toBe(4);
        expect(signature(edit.toGeometry())).toEqual(signature(g));
        expect(edit.extrudeRegion(top,0.3).length).toBe(8);
        expect(edit.isClosed).toBe(true);
    });

    it("keeps convex partitions editable, respects budgets and gives the same surface via either route",()=>{
        const opt = {...cc,partition:"convex",minAreaRatio:.1,levels:2,creaseAngle:1} as const;
        for (const [ring,holes] of [[square,[opening]],[[[-2,-2],[2,-2],[2,2],[1,2],[1,-1],[-1,-1],[-1,2],[-2,2]],[]]] as const) {
            const edit = EditableMesh.extrude(ring,0.5,{holes});
            const source = edit.toGeometry(), original = corners(source);
            const partial = subdivideGeometry(source,{...opt,maxTriangles:64});
            expect(partial.subdivisionStats.passes).toBe(0);
            expect(partial.subdivisionStats.smoothing).toEqual([]);
            expect(corners(partial)).toEqual(original);
            const surface = subdivideGeometry(source,opt);
            expect(surface.subdivisionStats.triangles).toBe(4*partial.subdivisionStats.nextTriangles!);
            expect(surface.subdivisionStats.smoothing![1]!.reducedVertices).toBeGreaterThan(0);
            expect(corners(source)).toEqual(original);
            const mid = subdivideGeometry(source,{...opt,levels:1});
            const resumed = subdivideGeometry(mid,{...cc,levels:1,minAreaRatio:.1,creases:mid.subdivisionStats.creases});
            expect(corners(resumed)).toEqual(corners(surface));
            edit.partitionFaces([0,1]);
            const explicit = subdivideGeometry(edit.toGeometry(),{...opt,partition:undefined});
            const signature = (g:BufferGeometry)=>corners(g).map(v=>JSON.stringify(v)).sort();
            expect(signature(explicit)).toEqual(signature(surface));
            expect(EditableMesh.fromGeometry(surface).isClosed).toBe(true);
            expect(new Raycaster(new Vector3(0,0,3)).intersectObject(new Mesh(surface)).length).toBe(0);
        }
        for (const minAreaRatio of [0,-1,1.1,NaN,Infinity]) expect(()=>subdivideGeometry(new PlaneGeometry(),{...opt,minAreaRatio})).toThrow("minAreaRatio");
        expect(()=>subdivideGeometry(new PlaneGeometry(),{partition:"convex"})).toThrow("partition");
        expect(()=>subdivideGeometry(new PlaneGeometry(),{minAreaRatio:.1})).toThrow("minAreaRatio");
    });

    it("bounds signed areas of both quad diagonals against linear subdivision, preserving all openings",()=>{
        const rect = (x:number,y:number,d:number)=>[[x,y],[x+d,y],[x+d,y+d],[x,y+d]] as const;
        const holes = Array.from({length:16},(_,i)=>rect(.5+i%4,.5+Math.floor(i/4),.5));
        const g = EditableMesh.extrude(rect(0,0,5),.5,{holes}).toGeometry().computeTangents();
        const opt = {...cc,partition:"convex",creaseAngle:1} as const;
        const linear = subdivideGeometry(g,{...opt,strength:0}), limited = subdivideGeometry(g,{...opt,minAreaRatio:.2});
        const at = (m: BufferGeometry,i:number)=>new Vector3().fromBufferAttribute(m.attributes.position,m.index!.array[i]);
        function area(m:BufferGeometry,i:number,j:number,k:number) {
            const o = at(m,i);
            return at(m,j).sub(o).cross(at(m,k).sub(o));
        }
        let smallest = Infinity;
        for (let i = 0; i < limited.indexCount; i+=6) for (const [a,b,c] of [[0,1,2],[0,2,5],[1,2,5],[1,5,0]]) {
            const ref = area(linear,i+a,i+b,i+c);
            smallest = Math.min(smallest,area(limited,i+a,i+b,i+c).dot(ref)/ref.lengthSq());
        }
        expect(smallest >= .2-1e-8).toBe(true);
        const out = subdivideGeometry(g,{...opt,minAreaRatio:.1,levels:2}), mesh = new Mesh(out);
        expect(JSON.stringify(auditGeometry(out).issues)).toBe("{}");
        expect(EditableMesh.fromGeometry(out).isClosed).toBe(true);
        for (const [[x,y]] of holes) {
            expect(new Raycaster(new Vector3(x+.25,y+.25,3)).intersectObject(mesh).length).toBe(0);
            const hits = new Raycaster(new Vector3(x+.75,y+.23,3)).intersectObject(mesh);
            expect(hits.length === 1 || hits.length === 2).toBe(true);
            for (const hit of hits) expect(hit.distance).toBeCloseTo(2.5,7);
            if (hits.length === 2) {
                const edge = hits.map(hit=>{
                    expect(Math.min(...hit.barycentric)).toBeCloseTo(0,8);
                    return hit.barycentric.flatMap((w,k)=>w > 1e-8 ? [out.index!.array[hit.faceIndex*3+k]] : []).sort();
                });
                expect(edge[0]).toEqual(edge[1]);
            }
        }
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
