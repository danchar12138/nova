import { BakedGeometry, BoxGeometry, BufferGeometry, EditableMesh, MeshSurfaceSampler, PlaneGeometry,
    displaceGeometry, mergeGeometries, smoothNormals, subdivideGeometry, surfaceSkin } from "nova";
import { expect, it } from "nova/test";

// Affine fields must commute with every geometric stencil, even with permuted slots and repeated joints.
function bind(g: BufferGeometry, shift = 0) {
    const offsets = [0], joints: number[] = [], weights: number[] = [];
    for (let i = 0; i < g.vertexCount; i++) {
        const a = 0.5 + g.attributes.position.getX(i)/4 + shift;
        joints.push(...(i%2 ? [300,2,2] : [2,300,2]));
        weights.push(...(i%2 ? [a,(1-a)/4,3*(1-a)/4] : [(1-a)/4,a,3*(1-a)/4]));
        offsets.push(joints.length);
    }
    return g.setSkin(offsets,joints,weights);
}
function check(g: BufferGeometry) {
    const skin = g.bakedSkin!, position = g.getAttribute("position")!;
    expect(skin.offsets.length).toBe(g.vertexCount+1);
    for (let i = 0; i < g.vertexCount; i++) {
        let sum = 0, a = 0;
        for (let k = skin.offsets[i]!; k < skin.offsets[i+1]!; k++) {
            sum += skin.weights[k]!;
            if (skin.joints[k] === 300) a += skin.weights[k]!;
        }
        expect(sum).toBeCloseTo(1,6);
        expect(a).toBeCloseTo(0.5+position.getX(i)/4,6);
    }
    const surface = new MeshSurfaceSampler(g);
    for (let k = 0; k < 31; k++) {
        const hit = surface.sample(k/31,0.37,0.61), field = surfaceSkin(hit);
        expect(field.size).toBe(2);
        expect(field.get(300)!).toBeCloseTo(0.5+hit.point.x/4,6);
        expect(field.get(2)!).toBeCloseTo(0.5-hit.point.x/4,6);
    }
}

it("skin field > follows adaptive, Loop and Catmull-Clark stencils through seams and crease duplicates", () => {
    const box = bind(new BoxGeometry(2,2,2)), plane = bind(new PlaneGeometry(2,2,2,2));
    for (const scheme of ["loop","catmull-clark"] as const) {
        check(subdivideGeometry(box,{scheme,levels:2,strength:0.75}));
        const sharp = subdivideGeometry(plane,{scheme,creases:[[1,4],[4,7]],levels:2});
        expect(sharp.vertexCount > new Set(sharp.attributes.vertexId.array).size).toBe(true);
        check(sharp);
    }
    check(subdivideGeometry(plane,{maxEdge:0.8}));
    check(subdivideGeometry(box,{maxTriangles:12}));
    check(displaceGeometry(plane,{maxEdge:0.5,scale:0.1,height:(u,v)=>u*v}));
    check(box.clone().toNonIndexed());
    expect(()=>mergeGeometries([box,new BoxGeometry()])).toThrow("incompatible skin");
    const sample = new MeshSurfaceSampler(box).sample(0,0.2,0.4);
    bind(box,0.1);
    expect(()=>surfaceSkin(sample)).toThrow("surface changed");
});

it("skin field > local fold limits apply the same stencil to split skin palettes",()=>{
    const panel = EditableMesh.extrude([[-1,-1],[1,-1],[1,1],[-1,1]],1,{
        holes:[[[-.5,-.5],[.5,-.5],[.5,.5],[-.5,.5]]]
    });
    const input = bind(panel.toGeometry());
    for (const scheme of ["loop","catmull-clark"] as const) {
        const options = {scheme,partition:scheme==="loop" ? undefined : "convex" as const,minAreaRatio:.25,creaseAngle:1,levels:3};
        const out = subdivideGeometry(input,options);
        expect(out.subdivisionStats.smoothing!.some(x=>x.reducedVertices>0)).toBe(true);
        check(out);
        expect(EditableMesh.fromGeometry(out).isClosed).toBe(true);
    }
    const edit = EditableMesh.fromGeometry(input,{polygons:true});
    edit.partitionFaces([0,1]); check(edit.toGeometry());
});

it("skin field > preserves weights on extruded walls, Boolean cut interiors, material partitions and repeated cuts", () => {
    const solid = (g: BufferGeometry)=>EditableMesh.fromGeometry(g,{polygons:true});
    const a = solid(bind(new BoxGeometry(2,2,2)));
    const walls = a.extrudeRegion([4],0.25);
    a.setMaterial(walls,2);
    check(mergeGeometries([...a.toMaterialGroups().values()],{sharedIds:true}));
    const cutter = new BoxGeometry(0.5,0.75,4).translate(0.25,0,0);
    expect(()=>a.boolean(solid(cutter),"subtract")).toThrow("shared skin");
    expect(()=>a.boolean(solid(bind(cutter,0.1)),"subtract")).toThrow("conflicting skin");
    const cut = a.boolean(solid(bind(cutter)),"subtract");
    check(cut.toGeometry());
    const next = cut.boolean(solid(bind(new BoxGeometry(0.25,0.5,4).translate(-0.5,0,0))),"subtract");
    expect(next.isClosed).toBe(true);
    check(subdivideGeometry(next.toGeometry()));
});

it("skin field > cold packed meshes enter each modeling operation without a materialization call", () => {
    function source() {
        const vertices = new Float32Array(48);
        for (const [i,[x,y]] of [[-1,-1],[1,-1],[0,1]].entries()) vertices.set([x,y,0,0,0,1,x,y],i*16);
        return new BakedGeometry(vertices,Uint32Array.of(0,1,2),[-1,-1,0],[1,1,0])
            .setSkin([0,2,4,6],[2,300,300,2,2,300],[3,1,3,1,1,1]);
    }
    const g = source();
    expect(()=>g.setSkin([0,2,3,4],[0,1,1,1],[1,1e-50,1,1])).toThrow("underflows");
    expect(()=>g.setSkin([0,2,3,4],[0,1,1,1],[1e35,1e-20,1,1])).toThrow("underflows");
    expect(g.clone().clearSkin().bakedSkin).toBe(undefined);
    check(g);
    check(mergeGeometries([source(),source()]));
    check(subdivideGeometry(source()));
    check(source().toNonIndexed());
    check(EditableMesh.fromGeometry(source(),{allowBoundary:true}).toGeometry());
    check(displaceGeometry(source(),{height:{data:Uint8Array.of(255),width:1,height:1},scale:0.1,maxEdge:0.5}));
});

it("skin field > imported diagonals split their adjacent bevel strips without tearing",()=>{
    const m=EditableMesh.fromGeometry(bind(new BoxGeometry(1,2,3).rotateY(.35)));
    m.bevelEdges("all",{radius:.15},5,"round");
    const g=m.toGeometry({requireUvArea:true});
    check(g);
    expect(EditableMesh.fromGeometry(g).isClosed).toBe(true);
});

it("skin field > oblique fillets preserve affine influences under a shared radius", () => {
    const shape = EditableMesh.extrude([[-1,-1],[1,-1],[.6,1],[-1.3,1]],2);
    const solid = EditableMesh.fromGeometry(bind(shape.toGeometry()),{polygons:true});
    solid.bevelEdges("all",{radius:.1},6,"round");
    check(solid.toGeometry({requireUvArea:true}));
});

it("skin field > spherical junctions preserve affine weights across strip seams", () => {
    const solid = EditableMesh.fromGeometry(bind(new BoxGeometry(2,2,2)),{polygons:true});
    solid.bevelEdges("all",.3,6,"round");
    const g = solid.toGeometry({requireUvArea:true});
    check(g);
    expect(EditableMesh.fromGeometry(g,{polygons:true}).isClosed).toBe(true);
});

it("skin field > rounded strips preserve joint weights across normal and material seams", () => {
    const solid = EditableMesh.fromGeometry(bind(new BoxGeometry(2,2,2)),{polygons:true});
    const ring = solid.bevelFace(4,.1,.2,5);
    solid.setMaterial(ring,3);
    const mesh = smoothNormals(solid.toGeometry(),{source:"corners",creaseAngle:.8});
    const skin = mesh.bakedSkin!, id = mesh.attributes.faceId;
    const weights = (i:number) => {
        let sum = 0;
        for(let j=skin.offsets[i]!;j<skin.offsets[i+1]!;j++) if(skin.joints[j]===300) sum+=skin.weights[j]!;
        return sum;
    };
    for (const face of ring) {
        const i = id.array.indexOf(face);
        expect(weights(i)).toBeCloseTo(weights(i+3),6);
        expect(weights(i+1)).toBeCloseTo(weights(i+2),6);
        expect(mesh.attributes.materialId.getX(i)).toBe(3);
    }
    expect(EditableMesh.fromGeometry(mesh,{polygons:true}).isClosed).toBe(true);
});

it("skin field > compacts interior poles and keeps boundary weights when dissolving a gridded surface", () => {
    const sheet = EditableMesh.fromGeometry(bind(new PlaneGeometry(2,2,2,2)),{allowBoundary:true});
    const ids = sheet.coplanarFaces(0);
    sheet.setMaterial([0],2);
    expect(()=>sheet.dissolveFaces(ids)).toThrow("mixed materials");
    const {mesh,faceId,vertexIds} = sheet.dissolveFaces(ids,{materialId:6});
    expect(mesh.faceCount).toBe(1);
    expect(mesh.face(faceId).materialId).toBe(6);
    expect(mesh.vertexCount).toBe(8);
    expect(vertexIds.filter(k=>k===-1).length).toBe(1);
    check(mesh.toGeometry());
    mesh.extrudeFace(faceId,.3);
    check(mesh.toGeometry());
});
