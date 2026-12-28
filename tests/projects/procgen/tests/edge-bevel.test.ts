import { BoxGeometry, BufferAttribute, BufferGeometry, EditableMesh, Physics, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

function prism(scale = 1) {
    return EditableMesh.extrude([[0,0],[4*scale,0],[3*scale,2*scale],[0,2*scale]],2*scale);
}

// Independently check the indexed collider and every split render corner before integrating volume.
function measure(mesh: EditableMesh) {
    const {vertices,indices} = mesh.toStaticMesh(), g = mesh.toGeometry({requireUvArea:true});
    const {position,normal,vertexId,uv} = g.attributes, render = g.index!.array;
    const point = (i:number) => new Vector3().fromArray(vertices,3*i);
    const directed = new Set<string>();
    expect(mesh.isClosed).toBe(true);
    expect(g.uvPrecision.degenerate).toBe(0);
    expect(uv.array.every(Number.isFinite)).toBe(true);
    expect(render.length).toBe(indices.length);
    expect(new Set(indices).size).toBe(mesh.vertexCount);
    let volume = 0;
    for (let i = 0; i < indices.length; i += 3) {
        const a = point(indices[i]), b = point(indices[i+1]), c = point(indices[i+2]);
        const cross = b.sub(a).cross(c.sub(a));
        volume += a.dot(cross)/6;
        cross.normalize();
        for (let j = 0; j < 3; j++) {
            const id = indices[i+j], k = render[i+j];
            directed.add(`${id}/${indices[i+(j+1)%3]}`);
            expect(vertexId.getX(k)).toBe(id);
            expect(new Vector3().fromBufferAttribute(position,k).distanceTo(point(id))).toBe(0);
            const n = new Vector3().fromBufferAttribute(normal,k);
            expect(n.length()).toBeCloseTo(1,5);
            expect(n.dot(cross)>0).toBe(true);
        }
    }
    expect(directed.size).toBe(indices.length);
    for (const edge of directed) expect(directed.has(edge.split("/").reverse().join("/"))).toBe(true);
    return volume;
}

describe("selected edge bevel",()=>{
    it("selects control edges once and rejects unsupported junctions without editing",()=>{
        const m = EditableMesh.fromGeometry(new BoxGeometry(2,3,4),{polygons:true});
        m.setMaterial([0],7);
        const ids = m.bevelEdges("all",.15,5,"round");
        expect(ids.length).toBe(12*5+8*25);
        expect(measure(m)>23).toBe(true);
        expect(ids.slice(60).filter(id=>m.face(id).materialId===7).length).toBe(4*25);
        const other = prism(), before = measure(other);
        expect(()=>other.bevelEdges("all",.2,4,"round")).toThrow("perpendicular");
        expect(()=>other.bevelEdges("all",.2,70000,"round")).toThrow("uint32");
        expect(()=>other.bevelEdges([[0,1]],.2,4,"round")).toThrow("three selected");
        expect(measure(other)).toBe(before);
    });

    it("matches rotated thin end caps to diagonal contacts at float32 precision",()=>{
        for (const i of [4,5,6]) {
            const g=new BoxGeometry(1,10,1).rotateX(i*.23).rotateY(i*.43);
            const m=EditableMesh.fromGeometry(g), reference=EditableMesh.fromGeometry(g,{polygons:true});
            m.bevelEdges("all",{radius:.35},4,"round");
            reference.bevelEdges("all",{radius:.35},4,"round");
            expect(measure(m)).toBeCloseTo(measure(reference),4);
        }
    });

    it("retains interior samples and rolls back if a panel triangle disappears",()=>{
        const make = (x:number)=>{
            const g=new BufferGeometry();
            g.setAttribute("position",new BufferAttribute(Float32Array.of(
                -1,-1,0, 1,-1,0, 1,1,0, -1,1,0, -1,-1,1, 1,-1,1, 1,1,1, -1,1,1, x,0,1),3));
            g.setIndex(new BufferAttribute(Uint16Array.of(0,2,1,0,3,2, 4,5,8,5,6,8,6,7,8,7,4,8,
                0,1,5,0,5,4, 1,2,6,1,6,5, 2,3,7,2,7,6, 3,0,4,3,4,7),1));
            return EditableMesh.fromGeometry(g);
        };
        const m=make(.15), original=m.face(2).rings[0][2], p=m.vertex(original);
        m.bevelEdges("all",.15,4,"round");
        expect(m.vertex(original).distanceTo(p)).toBe(0);
        expect(measure(m)>3.7).toBe(true);
        const narrow=make(.95), before=narrow.toStaticMesh();
        expect(()=>narrow.bevelEdges("all",.15,4,"round")).toThrow("source triangle");
        expect(narrow.toStaticMesh().indices).toEqual(before.indices);
        expect(narrow.toStaticMesh().vertices).toEqual(before.vertices);
    });

    it("clips imported diagonals without blending separate UV charts, materials or raw attributes",()=>{
        const g=new BoxGeometry(1.5,2,3).toNonIndexed();
        const samples = new Float32Array(g.vertexCount), slots = new Uint32Array(g.vertexCount);
        const {position,uv,normal}=g.attributes;
        for (let k=0;k<g.vertexCount;k++) {
            const id=Math.floor(k/3), x=position.getX(k), y=position.getY(k), z=position.getZ(k);
            slots[k]=id+1;
            samples[k]=x+2*y-3*z+id;
            uv.array[2*k]=id*4+(normal.getX(k) ? y : x);
            uv.array[2*k+1]=id*3+(normal.getZ(k) ? y : z);
        }
        g.setAttribute("materialId",new BufferAttribute(slots,1));
        g.setAttribute("field",new BufferAttribute(samples,1));
        g.setAttribute("label",new BufferAttribute(slots.slice(),1));
        const m=EditableMesh.fromGeometry(g,{vertexIds:EditableMesh.positionIds});
        const before=Array.from({length:12},(_,i)=>m.face(i));
        const added=m.bevelEdges("all",{radius:.1},5,"round");
        expect(added.length).toBe(12*5+8*25);
        const mesh=m.toGeometry({requireUvArea:true}), attr=mesh.attributes;
        let extra=0;
        for (let k=0;k<mesh.vertexCount;k++) {
            const id=attr.faceId.getX(k);
            expect(attr.label.getX(k)).toBe(attr.materialId.getX(k));
            if (id>=12) continue;
            const x=attr.position.getX(k), y=attr.position.getY(k), z=attr.position.getZ(k);
            expect(attr.sourceFaceId.getX(k)).toBe(before[id].sourceFaceId);
            expect(attr.materialId.getX(k)).toBe(id+1);
            expect(attr.label.getX(k)).toBe(id+1);
            expect(attr.field.getX(k)).toBeCloseTo(x+2*y-3*z+id,5);
            expect(attr.uv.getX(k)).toBeCloseTo(id*4+(normal.getX(id*3)?y:x),5);
            expect(attr.uv.getY(k)).toBeCloseTo(id*3+(normal.getZ(id*3)?y:z),5);
            if (m.face(id).rings[0].length>3) extra++;
        }
        expect(extra>0).toBe(true);
        const reference=EditableMesh.fromGeometry(new BoxGeometry(1.5,2,3),{polygons:true});
        reference.bevelEdges("all",{radius:.1},5,"round");
        expect(measure(m)).toBeCloseTo(measure(reference),5);
        expect(EditableMesh.fromGeometry(mesh).isClosed).toBe(true);
    });

    it("keeps a common radius, continuous normals and oriented UVs on oblique corners",()=>{
        for (const n of [2,3,7]) for (const i of [8,21,27]) {
            const g = new BoxGeometry(4,4,4), p = g.attributes.position;
            const a=1.4*Math.sin(i), b=1.4*Math.cos(i*2.1), c=1.4*Math.cos(i*.9);
            for (let k=0;k<g.vertexCount;k++) {
                const x=p.getX(k), y=p.getY(k), z=p.getZ(k);
                p.setXYZ(k,x+y*a+z*b,y+z*c,z);
            }
            delete g.attributes.normal;
            delete g.attributes.tangent;
            const m = EditableMesh.fromGeometry(g,{polygons:true}), radius=.06;
            const ids = m.bevelEdges("all",{radius},n,"round");
            const mesh = m.toGeometry({requireUvArea:true}), {uv,position,normal,vertexId,faceId}=mesh.attributes;
            const index=mesh.index!.array, normals=new Map<number,Vector3>();
            for (let j=0;j<mesh.vertexCount;j++) {
                const id = vertexId.getX(j), d = new Vector3().fromBufferAttribute(normal,j);
                if (normals.has(id)) expect(d.distanceTo(normals.get(id)!)<2e-5).toBe(true);
                normals.set(id,d);
                // The inverse shear gives plane equations independent of the strip solver.
                const v = new Vector3().fromBufferAttribute(position,j).addScaledVector(d,-radius);
                expect(Math.abs(v.z)+radius).toBeCloseTo(2,5);
                expect(Math.abs(v.y-c*v.z)+radius*Math.hypot(1,c)).toBeCloseTo(2,5);
                expect(Math.abs(v.x-a*v.y+(a*c-b)*v.z)+radius*Math.hypot(1,a,a*c-b)).toBeCloseTo(2,5);
            }
            for (let t=0;t<index.length;t+=3) {
                const x=index[t], y=index[t+1], z=index[t+2];
                if (faceId.getX(x)<ids[12*n]) continue;
                const area=(uv.getX(y)-uv.getX(x))*(uv.getY(z)-uv.getY(x))-(uv.getX(z)-uv.getX(x))*(uv.getY(y)-uv.getY(x));
                const v=(k:number)=>new Vector3().fromBufferAttribute(position,k);
                const ratio=area/v(y).sub(v(x)).cross(v(z).sub(v(x))).length();
                expect(ratio>.6 && ratio<1.8).toBe(true);
            }
            expect(measure(m)>60).toBe(true);
        }
    });

    it("checks radius clearance atomically and supports local three-edge selection",()=>{
        const m=prism(), before=measure(m);
        for (const radius of [0,Infinity,-1,NaN]) expect(()=>m.bevelEdges("all",{radius},4,"round")).toThrow("radius");
        expect(()=>m.bevelEdges("all",{radius:1.1},4,"round")).toThrow();
        expect(measure(m)).toBe(before);
        const ids=m.bevelEdges([[0,1],[1,2],[1,5]],{radius:.12},4,"round");
        expect(ids.length).toBe(28);
        expect(measure(m)<before).toBe(true);
    });

    it("accepts rotated float32 controls and keeps the spherical UV chart regular",()=>{
        for (const i of [1,7,13]) {
            const g = new BoxGeometry(1,2,3).rotateX(.11*i).rotateY(.53*i);
            const m = EditableMesh.fromGeometry(g,{polygons:true});
            const ids = m.bevelEdges("all",.12,7,"round");
            const mesh = m.toGeometry({requireUvArea:true}), {uv,position,faceId} = mesh.attributes;
            const index = mesh.index!.array;
            for (let j=0;j<index.length;j+=3) {
                const a=index[j], b=index[j+1], c=index[j+2];
                if (faceId.getX(a)<ids[12*7]) continue;
                const area = Math.abs((uv.getX(b)-uv.getX(a))*(uv.getY(c)-uv.getY(a))-
                    (uv.getX(c)-uv.getX(a))*(uv.getY(b)-uv.getY(a)));
                const p = (v:number)=>new Vector3().fromBufferAttribute(position,v);
                const ratio = area/p(b).sub(p(a)).cross(p(c).sub(p(a))).length();
                expect(Math.abs(ratio-1)<.05).toBe(true);
            }
            expect(measure(m)>5.8).toBe(true);
        }
    });

    it("shares analytic spherical junctions with every strip, in either direction",()=>{
        for (const scale of [1e-4,1,1e4]) for (const n of [2,3,6,9]) {
            const m = EditableMesh.extrude([[0,0],[4*scale,0],[4*scale,3*scale],[0,3*scale]],2*scale);
            const edges: [number,number][] = [];
            for (let i=0;i<6;i++) {
                const ring = m.face(i).rings[0];
                ring.forEach((a,k)=>{const b = ring[(k+1)%ring.length]; if (a<b) edges.push(n%2 ? [a,b] : [b,a]);});
            }
            const ids = m.bevelEdges(edges,.4*scale,n,"round");
            expect(ids.length).toBe(12*n+8*n*n);
            const volume = measure(m)/scale**3;
            const r = .4, a = 4-2*r, b = 3-2*r, c = 2-2*r;
            const exact = a*b*c+2*r*(a*b+b*c+c*a)+Math.PI*r*r*(a+b+c)+4*Math.PI*r**3/3;
            expect(Math.abs(volume-exact) < 2/n**2).toBe(true);
            const g = m.toGeometry(), {position,normal} = g.attributes;
            for (let i=0;i<g.vertexCount;i++) {
                const p = new Vector3().fromBufferAttribute(position,i).multiplyScalar(1/scale);
                const center = new Vector3(p.x<2?r:4-r,p.y<1.5?r:3-r,p.z<1?r:2-r);
                const d = p.sub(center);
                expect(d.length()).toBeCloseTo(r,5);
                expect(d.normalize().distanceTo(new Vector3().fromBufferAttribute(normal,i)) < 1e-5).toBe(true);
            }
        }
    });

    it("trims two connected edges of a trapezoid, counting the shared corner once",()=>{
        for (const scale of [.001,1,1000]) {
            const m = prism(scale).setMaterial([0],17), [a,b,,d] = m.face(0).rings[0];
            const w = .4, strips = m.bevelEdges([[d,a],[a,b]],w*scale);
            expect(strips).toEqual([6,7]);
            for (const id of strips) {
                expect(m.face(id).sourceFaceId).toBe(0);
                expect(m.face(id).materialId).toBe(17);
            }
            // At inset s, remaining XY area = integral from s to 2 of (4-y/2-s) dy.
            expect(measure(m)/scale**3).toBeCloseTo(14-3*w*w+5*w**3/12,5);
            expect(m.vertex(2).distanceTo(new Vector3(3*scale,2*scale,0))).toBe(0);
            if (scale === 1) {
                const world = new Physics({autoStep:false});
                try {
                    world.addBody(m.toStaticMesh());
                    for (const [x,y] of [[.1,.2],[.21,.07],[1,1]])
                        expect(world.raycast([x,y,3],[0,0,-1],4)!.distance).toBeCloseTo(1+w-Math.min(w,x,y),5);
                } finally { world.dispose(); }
            }
        }
    });

    it("uses the true dihedral of a 3-4-5 prism and unrolls a tangent circular section",()=>{
        for (const segments of [1,2,8]) {
            const m = EditableMesh.extrude([[0,0],[4,0],[0,3]],2);
            const w = .6, r = w/3, theta = Math.atan2(.6,-.8);
            const strips = m.bevelEdges([[1,4]],w,segments);
            const sector = .5*r*r*(segments*Math.sin(theta/segments)-Math.sin(theta));
            expect(measure(m)).toBeCloseTo(12-2*(.3*w*w-sector),5);
            const g = m.toGeometry(), {faceId,position,uv,normal,vertexId} = g.attributes;
            const seen = new Map<number,number[]>();
            for (let i = 0; i < g.vertexCount; i++) if (strips.includes(faceId.getX(i))) {
                const dx = position.getX(i)-(4-w), dy = position.getY(i)-r;
                expect(Math.hypot(dx,dy)).toBeCloseTo(r,5);
                if (segments > 1) {
                    expect(normal.getX(i)).toBeCloseTo(dx/r,5);
                    expect(normal.getY(i)).toBeCloseTo(dy/r,5);
                }
                const k = vertexId.getX(i), sample = [uv.getX(i),uv.getY(i),normal.getX(i),normal.getY(i)];
                if (seen.has(k)) for (const [j,x] of sample.entries()) expect(x).toBeCloseTo(seen.get(k)![j],6);
                seen.set(k,sample);
            }
            expect(seen.size).toBe(2*(segments+1));
        }
    });

    it("closes a rounded loop on sloping sides and retains its central through hole",()=>{
        const m = EditableMesh.extrude([[0,0],[4,0],[3,2],[0,2]],2,{holes:[[[1,.5],[2,.5],[2,1.5],[1,1.5]]]});
        const ring = m.face(0).rings[0];
        const ids = m.bevelEdges(ring.map((v,i)=>[v,ring[(i+1)%ring.length]]),.2,4);
        expect(ids.length).toBe(16);
        expect(m.face(0).rings.length).toBe(2);
        const volume = measure(m);
        expect(volume < 12 && volume > 11.8).toBe(true);
        expect(EditableMesh.fromGeometry(m.toGeometry()).isClosed).toBe(true);
    });

    it("refuses a setback intersecting a through hole without modifying the solid",()=>{
        const m = EditableMesh.extrude([[0,0],[4,0],[3,2],[0,2]],2,{holes:[[[1,.5],[2,.5],[2,1.5],[1,1.5]]]});
        const ring = m.face(0).rings[0], before=m.toStaticMesh();
        const bottom=ring.filter(i=>m.vertex(i).y===0);
        expect(bottom.length).toBe(2);
        expect(()=>m.bevelEdges([[bottom[0],bottom[1]]],.7,4)).toThrow();
        expect(m.toStaticMesh()).toEqual(before);
    });

    it("keeps split UV charts on an imported triangulated prism rotated off the extrusion axis",()=>{
        const g = prism().toGeometry(), {position,normal,uv,faceId} = g.attributes;
        // Rotate about Y. New coordinates are (z,y,-x). Give the top and front unrelated UV charts.
        for (let i = 0; i < g.vertexCount; i++) {
            const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
            position.setXYZ(i,z,y,-x);
            normal.setXYZ(i,normal.getZ(i),normal.getY(i),-normal.getX(i));
            if (faceId.getX(i) === 0) uv.array.set([10+2*x,8-y],2*i);
            if (faceId.getX(i) === 2) uv.array.set([-3*x,z-4],2*i);
        }
        const m = EditableMesh.fromGeometry(g), count = m.faceCount;
        const find = (x:number) => Array.from({length:m.vertexCount},(_,i)=>i)
            .find(i=>m.vertex(i).distanceTo(new Vector3(2,0,-x))===0)!;
        m.bevelEdges([[find(0),find(4)]],.25,4);
        const output = m.toGeometry().attributes;
        let cap = 0, wall = 0;
        for (let k = 0; k < output.position.count; k++) {
            if (output.faceId.getX(k) >= count) continue;
            const x = -output.position.getZ(k), y = output.position.getY(k), z = output.position.getX(k);
            const source = output.sourceFaceId.getX(k);
            if (source === 0) {
                expect(output.uv.getX(k)).toBeCloseTo(10+2*x,5);
                expect(output.uv.getY(k)).toBeCloseTo(8-y,5);
                if (y === .25) cap++;
            }
            if (source === 2) {
                expect(output.uv.getX(k)).toBeCloseTo(-3*x,5);
                expect(output.uv.getY(k)).toBeCloseTo(z-4,5);
                if (z === 1.75) wall++;
            }
        }
        expect(cap >= 3 && wall >= 3).toBe(true);
        expect(measure(m) < 14).toBe(true);
    });

    it("meets three cuts at a shared vertex independently of edge order and orientation",()=>{
        for (const segments of [1,5]) {
            const first = prism(), second = prism();
            first.bevelEdges([[7,4],[4,5],[0,4]],.3,segments);
            second.bevelEdges([[4,0],[5,4],[4,7]],.3,segments);
            const volume = measure(first);
            expect(measure(second)).toBeCloseTo(volume,5);
            expect(first.vertexCount).toBe(second.vertexCount);
            if (segments === 1) {
                const center = new Vector3(.15,.15,1.85);
                const nearest = Math.min(...Array.from({length:first.vertexCount},(_,i)=>first.vertex(i).distanceTo(center)));
                expect(nearest).toBeCloseTo(0,8);
            }
        }
    });

    it("cuts between two valence-four vertices without assuming planar end caps",()=>{
        const g = new BufferGeometry();
        g.setAttribute("position",new BufferAttribute(Float32Array.of(0,0,1, 1,0,0, 0,1,0, -1,0,0, 0,-1,0, 0,0,-1),3));
        g.setIndex(new BufferAttribute(Uint16Array.of(0,1,2, 0,2,3, 0,3,4, 0,4,1, 5,2,1, 5,3,2, 5,4,3, 5,1,4),1));
        const m = EditableMesh.fromGeometry(g), w = .3, delta = w*Math.sqrt(2/3);
        const [cut] = m.bevelEdges([[0,1]],w);
        // In the unit octahedron |x|+|y|+|z|<=1, integrate the removed region x+z>1-delta.
        expect(measure(m)).toBeCloseTo(4/3-delta**2+delta**3/3,6);
        const ring = m.face(cut).rings[0];
        expect(ring.length).toBe(6);
        for (const id of ring) {
            const p = m.vertex(id);
            expect(p.x+p.z).toBeCloseTo(1-delta,8);
        }
    });

    it("trims a reentrant corner locally and leaves the far arms intact",()=>{
        for (const n of [1,3,8]) {
            const m = EditableMesh.extrude([[0,0],[3,0],[3,1],[1,1],[1,3],[0,3]],2);
            const before = m.vertex(4).clone();
            m.bevelEdges([[3,9]],.25,n);
            expect(measure(m)).toBeCloseTo(10+2*.25**2*(1-.5*n*Math.sin(Math.PI/(2*n))),5);
            expect(m.vertex(4).distanceTo(before)).toBe(0);
        }
    });

    it("rejects duplicate, missing, over-wide and coplanar cuts without partial edits",()=>{
        const m = prism(), before = m.toStaticMesh(), uv = m.toGeometry().attributes.uv.array;
        expect(()=>m.bevelEdges([[4,5],[5,4]],.2,3)).toThrow("duplicate");
        expect(()=>m.bevelEdges([[4,6]],.2)).toThrow("shared edge");
        expect(()=>m.bevelEdges([[4,5]],2)).toThrow("reaches vertex");
        expect(()=>m.bevelEdges([[4,5]],1e-14)).toThrow("precision");
        expect(()=>m.bevelEdges([[4,5]],1e-8)).toThrow("float32");

        expect(()=>m.bevelEdges([[4,5]],.2,0)).toThrow("segments");
        expect(m.toStaticMesh()).toEqual(before);
        expect(m.toGeometry().attributes.uv.array).toEqual(uv);
        const [p,q] = m.triangulateFaces([0]);
        const [a,b] = m.face(p).rings[0].filter(v=>m.face(q).rings[0].includes(v));
        expect(()=>m.bevelEdges([[a,b]],.2)).toThrow("convex");
    });
});
