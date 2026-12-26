import { BoxGeometry, CapsuleGeometry, CircleGeometry, ConeGeometry, CylinderGeometry, RingGeometry, SphereGeometry, TorusGeometry, TorusKnotGeometry,
    auditGeometry, BufferAttribute, BufferGeometry, displaceGeometry, EditableMesh, extrude, loft, mergeGeometries,
    Mesh, MeshBasicMaterial, OrthographicCamera, Physics, PlaneGeometry, Raycaster, Renderer, Scene, smoothNormals, subdivideGeometry, tube, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

const square = [[-1,-1],[1,-1],[1,1],[-1,1]] as const;
const hole = [[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]] as const;
const triangle = () => new BufferGeometry().setAttribute("position", new BufferAttribute(new Float32Array([0,0,0,1,0,0,0,1,0]),3));
const ray = (x: number,y: number) => new Raycaster(new Vector3(x,y,4));

function annulus() {
    const open = extrude(square,1,{holes:[hole],caps:false});
    const sheet = EditableMesh.fromGeometry(open,{allowBoundary:true});
    expect(sheet.isClosed).toBe(false);
    expect(sheet.boundaryLoops().length).toBe(4);
    expect(() => sheet.boolean(sheet,"union")).toThrow("closed");
    for (const z of [0,1]) {
        const rings = sheet.boundaryLoops().filter(r => sheet.vertex(r[0]).z === z);
        const [outer,inner] = rings.sort((a,b) => sheet.vertex(b[0]).length()-sheet.vertex(a[0]).length());
        const id = sheet.fillBoundary(outer[1],{holes:[inner[2]],materialId:z+4});
        expect(sheet.face(id).normal.z).toBeCloseTo(z ? 1 : -1,6);
    }
    expect(sheet.isClosed).toBe(true);
    return sheet;
}

describe("refinement", () => {
    it("matches Loop stencils at boundaries, extraordinary vertices, interior edges and fixed corners", () => {
        const open = subdivideGeometry(triangle(),{scheme:"loop"});
        expect(Array.from(open.attributes.position.array)).toEqual([0.125,0.125,0, 0.75,0.125,0, 0.125,0.75,0, 0.5,0,0, 0.5,0.5,0, 0,0.5,0]);
        const tetra = new BufferGeometry().setAttribute("position",new BufferAttribute(new Float32Array([
            1,1,1, 1,-1,-1, -1,1,-1, -1,-1,1]),3)).setIndex([0,1,2, 0,3,1, 0,2,3, 1,3,2]);
        const smooth = subdivideGeometry(tetra,{scheme:"loop"});
        expect(Array.from(smooth.attributes.position.array.slice(0,3))).toEqual([0.25,0.25,0.25]);
        expect(Array.from(smooth.attributes.position.array.slice(12,15))).toEqual([0.5,0,0]);
        const sharp = subdivideGeometry(tetra,{scheme:"loop",creaseAngle:1});
        expect(sharp.subdivisionStats.creases.length).toBe(12);
        expect(sharp.vertexCount).toBe(24);
        expect(new Set(sharp.attributes.vertexId.array).size).toBe(10);
        expect(EditableMesh.fromGeometry(sharp).isClosed).toBe(true);
        expect(Array.from(sharp.attributes.position.array.slice(0,3))).toEqual([1,1,1]);
        expect(Array.from(sharp.attributes.position.array.slice(12,15))).toEqual([1,0,0]);
        expect(tetra.vertexCount).toBe(4);
        expect(tetra.hasAttribute("vertexId")).toBe(false);
    });

    it("keeps explicit creases editable across levels and splits only their shading fans", () => {
        const fold = new BufferGeometry().setAttribute("position",new BufferAttribute(new Float32Array([
            0,0,0, 1,0,0, 0,1,0, 0,0,1]),3)).setIndex([0,1,2,1,0,3]);
        fold.setAttribute("mask",new BufferAttribute(new Uint8Array([1,9,17,25]),1,true));
        const opt = {scheme:"loop",creases:[[0,1]]} as const;
        const partial = subdivideGeometry(fold,{...opt,levels:2,maxTriangles:8});
        expect(partial.subdivisionStats.nextTriangles).toBe(32);
        expect(partial.subdivisionStats.creases.length).toBe(2);
        const continued = subdivideGeometry(partial,{scheme:"loop",creases:partial.subdivisionStats.creases});
        const direct = subdivideGeometry(fold,{...opt,levels:2});
        expect(direct.subdivisionStats.creases.length).toBe(4);
        const corners = (g: BufferGeometry) => Array.from(g.index!.array,i=>[g.attributes.mask.getX(i),
            ...Array.from(g.attributes.position.array.slice(3*i,3*i+3)),...Array.from(g.attributes.normal.array.slice(3*i,3*i+3))]);
        expect(corners(continued)).toEqual(corners(direct));
        const ridge = corners(direct).filter(([,x,y,z])=>x===0.5 && y===0 && z===0);
        expect(new Set(ridge.map(c=>c[0])).size).toBe(1);
        expect(ridge[0][0]).toBe(5);
        expect(new Set(ridge.map(c=>c[5])).size).toBe(2);
        expect(EditableMesh.fromGeometry(direct.clone().deleteAttribute("mask"),{allowBoundary:true}).boundaryLoops().length).toBe(1);
    });

    it("smooths through UV seams and preserves face labels and topology at angle-selected creases", () => {
        const box = new BoxGeometry(), original = box.attributes.position.array.slice();
        const rounded = subdivideGeometry(box,{scheme:"loop",levels:3});
        expect(rounded.subdivisionStats.triangles).toBe(768);
        expect(rounded.subdivisionStats.creases.length).toBe(0);
        expect(rounded.attributes.position.getX(0) < 0.5).toBe(true);
        expect(box.attributes.position.array).toEqual(original);
        const byId = new Map<number,number[]>();
        for (const [i,id] of rounded.attributes.vertexId.array.entries()) {
            const n = Array.from(rounded.attributes.normal.array.slice(i*3,i*3+3));
            if (byId.has(id)) expect(n).toEqual(byId.get(id));
            byId.set(id,n);
        }
        expect(byId.size).toBe(386);
        const hard = subdivideGeometry(box,{scheme:"loop",levels:2,creaseAngle:Math.PI/2});
        expect(hard.subdivisionStats.creases.length).toBe(48);
        expect(hard.attributes.position.array.slice(0,original.length)).toEqual(original);
        const solid = annulus(), parts = [...solid.toMaterialGroups().values()];
        const ring = mergeGeometries(parts,{sharedIds:true});
        const controls = {scheme:"loop",levels:2,creaseAngle:1} as const;
        expect(() => subdivideGeometry(ring,controls)).toThrow("collapses");
        const guarded = subdivideGeometry(ring,{...controls,minAreaRatio:0.1});
        expect(guarded.subdivisionStats.smoothing!.some(s=>s.minimumStrength<1)).toBe(true);
        expect(EditableMesh.fromGeometry(guarded).isClosed).toBe(true);
        expect(JSON.stringify(auditGeometry(guarded).issues)).toBe("{}");
        const refined = subdivideGeometry(ring,{...controls,strength:0.5});
        expect(ray(0.7,0.27).intersectObject(new Mesh(refined,new MeshBasicMaterial()))[0].materialId).toBe(5);
        for (const g of [rounded,hard,refined,subdivideGeometry(new SphereGeometry(),{scheme:"loop"})]) {
            expect(JSON.stringify(auditGeometry(g).issues)).toBe("{}");
            expect(EditableMesh.fromGeometry(g).isClosed).toBe(true);
        }
    });

    it("rejects non-manifold fans, ambiguous directions and invalid Loop controls before publication", () => {
        const opt = {scheme:"loop"} as const;
        const g = new BufferGeometry().setAttribute("position",new BufferAttribute(new Float32Array([
            0,0,0,1,0,0,0,1,0,0,0,1,-1,0,0]),3));
        expect(() => subdivideGeometry(g.setIndex([0,1,2,0,3,4]),opt)).toThrow("fan");
        expect(() => subdivideGeometry(g.setIndex([0,1,2,0,1,3]),opt)).toThrow("edge");
        expect(() => subdivideGeometry(g.setIndex([0,1,2,1,0,3,0,1,3]),opt)).toThrow("edge");
        expect(() => subdivideGeometry(triangle(),{...opt,maxEdge:1})).toThrow("levels");
        expect(() => subdivideGeometry(triangle(),{...opt,strength:1.1})).toThrow("strength");
        expect(() => subdivideGeometry(triangle(),{...opt,creaseAngle:4})).toThrow("radians");
        expect(() => subdivideGeometry(triangle(),{...opt,creases:[[1,4]],maxTriangles:1})).toThrow("missing crease");
        expect(() => subdivideGeometry(triangle(),{creases:[]})).toThrow("loop");
        const limited = subdivideGeometry(triangle(),{...opt,maxTriangles:1});
        expect(limited.attributes.position.array).toEqual(triangle().attributes.position.array);
        expect(limited.subdivisionStats.nextTriangles).toBe(4);
    });

    it("preserves exact primitive seams, hard edges and orthogonal tangents through refinement", () => {
        const closed: BufferGeometry[] = [new BoxGeometry(1,1,1,2,3,4),new SphereGeometry(),new CylinderGeometry(),new ConeGeometry(),
            new TorusGeometry(),new TorusKnotGeometry(),new CapsuleGeometry()];
        for (const g of [...closed,new PlaneGeometry(),new CircleGeometry(),new RingGeometry()]) {
            const expected = closed.includes(g) ? 0 : g instanceof RingGeometry ? 2 : 1;
            const finer = subdivideGeometry(g);
            expect(JSON.stringify(auditGeometry(finer).issues)).toBe("{}");
            const solid = EditableMesh.fromGeometry(finer,{allowBoundary:true});
            expect(solid.boundaryLoops().length).toBe(expected);
            const render = solid.toGeometry();
            const src = finer.attributes.tangent.array, dest = render.attributes.tangent.array;
            let errors = 0;
            for (const [i,index] of finer.index!.array.entries()) for (let j = 0; j < 4; j++) {
                if (src[4*index+j] !== dest[4*render.index!.array[i]+j]) errors++;
            }
            expect(errors).toBe(0);
        }
    });

    it("imports an open sheet, extrudes to its edge and caps oriented boundary loops atomically", () => {
        const open = tube([[0,0,0],[2,3,4]],1,24,{caps:false});
        const sheet = EditableMesh.fromGeometry(open,{allowBoundary:true});
        const loops = sheet.boundaryLoops();
        expect(loops.length).toBe(2);
        const before = sheet.toStaticMesh();
        expect(() => sheet.fillBoundary(loops[0][0],{holes:[loops[1][0]]})).toThrow("non-planar");
        expect(() => sheet.fillBoundary(loops[0][0],{holes:[loops[0][1]]})).toThrow("distinct");
        expect(sheet.toStaticMesh()).toEqual(before);
        for (const ring of loops) sheet.fillBoundary(ring[1]);
        expect(sheet.boundaryLoops().length).toBe(0);
        expect(sheet.boolean(sheet,"subtract").faceCount).toBe(0);
        const surface = loft([[[0,0,0],[1,0,0]],[[0,1,0],[1,1,0]]],{closed:false});
        const patch = EditableMesh.fromGeometry(surface,{allowBoundary:true});
        expect(() => patch.fillBoundary(patch.boundaryLoops()[0][0])).toThrow("overlap");
        const region = patch.coplanarFaces(0);
        expect(region.length).toBe(2);
        expect(patch.extrudeRegion(region,1).length).toBe(4);
        expect(patch.boundaryLoops()[0].length).toBe(4);
        patch.fillBoundary(patch.boundaryLoops()[0][0]);
        expect(patch.isClosed).toBe(true);
        expect(EditableMesh.fromGeometry(patch.toGeometry()).isClosed).toBe(true);
    });

    it("preserves typed channels, raw labels and separate topology when concatenating identical positions", () => {
        const g = EditableMesh.extrude(square,1).setMaterial([0],7).toGeometry();
        const mask = new Uint8Array(g.vertexCount).map((_,i) => i*7);
        g.setAttribute("mask",new BufferAttribute(mask,1,true));
        const both = mergeGeometries([g,g]);
        expect(new Set(both.attributes.vertexId.array).size).toBe(16);
        expect(new Set(both.attributes.faceId.array).size).toBe(12);
        expect(new Set(both.attributes.materialId.array).size).toBe(2);
        expect(both.attributes.mask.normalized).toBe(true);
        expect(both.attributes.mask.array instanceof Uint8Array).toBe(true);
        expect(Array.from(both.attributes.mask.array)).toEqual([...mask,...mask]);
        both.attributes.mask.array[1] = 99;
        expect(mask[1]).toBe(7);
        expect(() => mergeGeometries([g,g.clone().deleteAttribute("mask")])).toThrow("mask");
        expect(() => mergeGeometries([g,g.clone().translate(2,0,0)],{sharedIds:true})).toThrow("conflicting");
    });

    it("reconnects material partitions, refines seams, and keeps a punched hole visible and passable", async () => {
        const solid = annulus(), parts = [...solid.toMaterialGroups().values()];
        expect(parts.length).toBe(3);
        const combined = mergeGeometries(parts,{sharedIds:true});
        const refined = subdivideGeometry(combined,{levels:2});
        expect(refined.indexCount).toBe(16*combined.indexCount);
        expect(EditableMesh.fromGeometry(refined).isClosed).toBe(true);
        const visible = new Mesh(refined,new MeshBasicMaterial({color:0xffffff}));
        const picked = ray(0.7,0.27).intersectObject(visible)[0];
        expect(picked.materialId).toBe(5);
        expect(picked.faceId).toBe(solid.faceCount-1);
        expect(ray(0,0).intersectObject(visible).length).toBe(0);
        const world = new Physics({autoStep:false});
        try {
            world.addBody(EditableMesh.fromGeometry(refined).toStaticMesh());
            expect(world.raycast([0.7,0.27,4],[0,0,-1],6)!.distance).toBeCloseTo(picked.distance,5);
            expect(world.sweepSphere([0,0,4],[0,0,-1],6,0.35)).toBe(null);
        } finally { world.dispose(); }
        const camera = new OrthographicCamera(-2,2,2,-2,0.01,10), scene = new Scene();
        camera.position.set(0,0,4); scene.add(visible);
        const r = new Renderer({width:128,height:128,present:false,upscaler:"off"});
        try {
            r.render(scene,camera);
            const shot = await r.outputTexture.read(), bytes = new Uint8Array(shot.data);
            let diff = 0;
            for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
                const radius = Math.max(Math.abs(x-63.5),Math.abs(y-63.5));
                if ((bytes[y*shot.rowPitch+4*x]>64) !== (radius < 32 && radius > 16)) diff++;
            }
            expect(diff).toBe(0);
        } finally { r.dispose(); }
    });

    it("matches exact boundary costs, interpolates labels only with an explicit rule and stops before an entire pass", () => {
        const g = triangle().setAttribute("tag",new BufferAttribute(new Uint16Array([4,8,12]),1));
        g.setAttribute("mask",new BufferAttribute(new Uint8Array([0,255,0]),1,true));
        expect(() => subdivideGeometry(g)).toThrow("ambiguous tag");
        const coarse = subdivideGeometry(g,{maxEdge:0.8,maxTriangles:3});
        expect(coarse.subdivisionStats.nextTriangles).toBe(4);
        expect(coarse.subdivisionStats.limited).toBe(true);
        expect(coarse.indexCount).toBe(3);
        const exact = subdivideGeometry(g,{maxEdge:0.8,maxTriangles:4,interpolate:{tag:(a,b)=>[Math.min(a[0],b[0])]}});
        expect(exact.subdivisionStats.triangles).toBe(4);
        expect(exact.subdivisionStats.longestEdge).toBeCloseTo(Math.SQRT1_2,6);
        expect(exact.subdivisionStats.limited).toBe(false);
        expect(exact.attributes.mask.getX(3)).toBe(128);
        expect(exact.attributes.tag.getX(3)).toBe(4);
        expect(g.vertexCount).toBe(3);
        expect(() => subdivideGeometry(g,{interpolate:{tag:()=>[1e9]}})).toThrow("midpoint");
        expect(() => subdivideGeometry(g,{levels:2,maxEdge:0.25})).toThrow("levels");
    });

    it("rejects nonfinite data and float32 splits that lose the original surface", () => {
        const g = triangle();
        g.attributes.position.setXYZ(0,2**23,0,0).setXYZ(1,2**23+1,0,0).setXYZ(2,2**23,1,0);
        expect(() => subdivideGeometry(g)).toThrow("float32");
        g.attributes.position.setXYZ(0,NaN,0,0);
        expect(() => subdivideGeometry(g)).toThrow("non-finite");
        expect(() => subdivideGeometry(triangle().setIndex([0,0,2]))).toThrow("degenerate");
    });

    it("keeps every one- and two-edge split oriented and propagates disjoint IDs through adaptive refinement", () => {
        for (const order of [[0,1,2],[1,2,0],[2,0,1]]) for (const height of [1,2]) {
            const g = triangle().setIndex(order);
            g.attributes.position.setXYZ(2,0,height,0);
            const m = subdivideGeometry(g,{maxEdge:1.25});
            let area = 0;
            for (let j = 0; j < m.indexCount; j+=3) {
                const [a,b,c] = [0,1,2].map(k => new Vector3().fromBufferAttribute(m.attributes.position,m.index!.array[j+k]));
                const twice = b.sub(a).cross(c.sub(a)).z;
                expect(twice > 0).toBe(true); area += twice*0.5;
            }
            expect(area).toBeCloseTo(height*0.5,6);
            expect(m.subdivisionStats.longestEdge <= 1.25).toBe(true);
        }
        const m = subdivideGeometry(tube([[0,0,0],[0,0,4]],1,16),{maxEdge:0.45});
        expect(EditableMesh.fromGeometry(m).isClosed).toBe(true);
        expect(JSON.stringify(auditGeometry(m).issues)).toBe("{}");
    });

    it("rejects conflicting seam heights and keeps intentional hard normals, custom data and topology", () => {
        const g = EditableMesh.extrude(square,1).toGeometry();
        const unchanged = displaceGeometry(g,{height:()=>1,scale:0,maxEdge:4});
        for (const name of Object.keys(g.attributes)) expect(Array.from(unchanged.attributes[name].array)).toEqual(Array.from(g.attributes[name].array));
        const opts = {height:()=>1,scale:0.1,maxEdge:4};
        expect(() => displaceGeometry(g,opts)).toThrow("conflicting displacement");
        const result = displaceGeometry(g,{...opts,seams:"average"});
        expect(result.displaceStats.resolvedSeams).toBe(8);
        expect(result.attributes.normal.getZ(0)).toBeCloseTo(1,6);
        expect(EditableMesh.fromGeometry(result).isClosed).toBe(true);
        const custom = displaceGeometry(g,{...opts,seams:(id,targets)=>targets[0]});
        expect(custom.displaceStats.resolvedSeams).toBe(8);
        expect(EditableMesh.fromGeometry(custom).isClosed).toBe(true);
        expect(() => displaceGeometry(g,{...opts,height:()=>NaN})).toThrow("vertex 0");
        expect(() => displaceGeometry(g,{...opts,height:{data:[0],width:1,height:1,channel:1}})).toThrow("channel");
    });

    it("samples the image on the refined UVs and updates tangents on a real sloped plane", () => {
        const g = new PlaneGeometry(2,2);
        const result = displaceGeometry(g,{height:{width:2,height:1,data:new Uint8Array([0,255]),wrap:false},scale:1,maxEdge:1.5});
        const {position,uv,tangent,normal} = result.attributes;
        expect(position.count).toBe(9);
        for (let i = 0; i < position.count; i++) {
            expect(position.getZ(i)).toBeCloseTo(uv.getX(i)-0.5,6);
            const n = new Vector3().fromBufferAttribute(normal,i), t = new Vector3().fromBufferAttribute(tangent,i);
            expect(n.dot(t)).toBeCloseTo(0,6);
            expect(n.distanceTo(new Vector3(-1,0,2).normalize())).toBeCloseTo(0,5);
        }
    });
});

describe("smooth normals", () => {
    it("splits only the requested crease and preserves vertex ownership, labels and source", () => {
        const g = new BufferGeometry().setAttribute("position",new BufferAttribute(
            new Float32Array([0,0,0,1,0,0,0,1,0,0,0,1]),3)).setIndex([0,1,2,1,0,3]);
        g.setAttribute("label", new BufferAttribute(new Uint8Array([20,30,40,50]),1));
        g.polygonTriangles = new Uint32Array([1,1]);
        const rounded = smoothNormals(g);
        expect(rounded.vertexCount).toBe(4);
        expect(rounded.attributes.normal.getY(0)).toBeCloseTo(Math.SQRT1_2,6);
        expect(rounded.attributes.normal.getZ(0)).toBeCloseTo(Math.SQRT1_2,6);
        for (const sharp of [smoothNormals(g,{creases:[[0,1]]}), smoothNormals(g,{creaseAngle:1})]) {
            expect(sharp.vertexCount).toBe(6);
            expect(sharp.polygonTriangles).toEqual(g.polygonTriangles);
            for(let i=0;i<6;i++) {
                const k=sharp.index!.array[i];
                expect(sharp.attributes.normal.getZ(k)).toBe(i<3?1:0);
                expect(sharp.attributes.vertexId.getX(k)).toBe(g.index!.array[i]);
                expect(sharp.attributes.label.getX(k)).toBe(g.attributes.label.getX(g.index!.array[i]));
            }
        }
        expect(g.attributes.normal).toBe(undefined);
        expect(g.vertexCount).toBe(4);
        expect(()=>smoothNormals(g,{source:"corners"})).toThrow("input normals");
        expect(()=>smoothNormals(g,{creases:[[0,8]]})).toThrow("missing crease");
        expect(smoothNormals(triangle()).attributes.normal.getZ(0)).toBe(1);
    });
});
