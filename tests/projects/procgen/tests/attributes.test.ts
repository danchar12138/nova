import { BoxGeometry, BufferAttribute, BufferGeometry, EditableMesh, extrude, mergeGeometries, Mesh, MeshBasicMaterial,
    OrthographicCamera, Renderer, Scene, subdivideGeometry, auditGeometry } from "nova";
import { describe, expect, it } from "nova/test";

const square = [[-1,-1],[1,-1],[1,1],[-1,1]] as const;
const hole = [[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]] as const;
const editable = (g: BufferGeometry)=>EditableMesh.fromGeometry(g,{polygons:true});
function paint(g: BufferGeometry) {
    const p = g.attributes.position, color = new Float32Array(p.count*3), uv1 = new Float32Array(p.count*2);
    const pair = new Uint8Array(p.count*2);
    for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i);
        color.set([(1-x)/2,(1+x)/2,0],3*i);
        uv1.set([x+2*y,2*x-y],2*i);
        pair.set([100+80*x,110+100*y],2*i);
    }
    return g.setAttribute("color",new BufferAttribute(color,3)).setAttribute("uv1",new BufferAttribute(uv1,2))
        .setAttribute("pair",new BufferAttribute(pair,2,true));
}
function verify(g: BufferGeometry, cuts = 0) {
    const {position:p,color,uv1,pair} = g.attributes;
    expect(pair.normalized).toBe(true);
    expect(pair.array instanceof Uint8Array).toBe(true);
    expect(uv1.itemSize).toBe(2);
    for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i);
        expect(uv1.getX(i)).toBeCloseTo(x+2*y,6);
        expect(uv1.getY(i)).toBeCloseTo(2*x-y,6);
        expect(color.getX(i)).toBeCloseTo((1-x)/2,6);
        expect(color.getY(i)).toBeCloseTo((1+x)/2,6);
        // Raw normalized storage rounds by at most 1/2 unit per Boolean, plus float32 snapshot error.
        expect(Math.abs(pair.getX(i)-(100+80*x)) <= 0.5*cuts+1e-5).toBe(true);
        expect(Math.abs(pair.getY(i)-(110+100*y)) <= 0.5*cuts+1e-5).toBe(true);
    }
}

describe("editable attributes",()=>{
    it("preserves raw seam samples through import, hole wall creation, splitting, merging and subdivision",()=>{
        for (const region of [true,false]) {
            const source = paint(EditableMesh.extrude(square,1,{holes:[hole]}).toGeometry());
            const tags = Uint32Array.from(source.attributes.faceId.array,v=>0xffffffff-v);
            source.setAttribute("tag",new BufferAttribute(tags,1));
            const solid = editable(source);
            tags.fill(0); source.attributes.color.array.fill(0);
            const walls = region ? solid.extrudeRegion([0],0.25) : solid.extrudeFace(0,0.25);
            expect(walls.length).toBe(8);
            solid.setMaterial(walls,7);
            const part = solid.toMaterialGroups().get(7)!;
            expect(part.attributes.tag.array.every(v=>v===0xffffffff)).toBe(true);
            verify(part);
            solid.triangulateFaces([0,1]);
            const joined = mergeGeometries([...solid.toMaterialGroups().values()],{sharedIds:true});
            verify(joined);
            for (let i=0;i<joined.vertexCount;i++) expect(joined.attributes.tag.getX(i)).toBe(0xffffffff-joined.attributes.sourceFaceId.getX(i));
            const out = subdivideGeometry(joined,{scheme:"catmull-clark",creaseAngle:1,levels:2});
            expect(out.attributes.tag.array.some(v=>v===0xffffffff)).toBe(true);
            expect(EditableMesh.fromGeometry(out).isClosed).toBe(true);
            part.attributes.tag.array.fill(0);
            expect(solid.toGeometry().attributes.tag.getX(0)).toBe(0xffffffff);
        }
    });

    it("fills continuous boundary data directly, reports seams and leaves failed operations untouched",()=>{
        const g = paint(extrude(square,1,{caps:false}));
        const options = {allowBoundary:true,polygons:true};
        const first = EditableMesh.fromGeometry(g,options);
        for (const loop of first.boundaryLoops()) first.fillBoundary(loop[0]);
        expect(first.isClosed).toBe(true);
        verify(first.toGeometry());
        g.setAttribute("slot",new BufferAttribute(Int32Array.from({length:g.vertexCount},(_,i)=>i),1));
        const sheet = EditableMesh.fromGeometry(g,options), start = sheet.boundaryLoops()[0][0];
        expect(()=>sheet.fillBoundary(start)).toThrow("interpolate.slot");
        expect(()=>sheet.fillBoundary(start,{interpolate:{slot:()=>[2**31]}})).toThrow("invalid slot");
        expect(()=>sheet.fillBoundary(start,{interpolate:{other:()=>[1]}})).toThrow("other");
        expect(sheet.boundaryLoops().length).toBe(2);
        const id = sheet.fillBoundary(start,{interpolate:{slot:({values,weights})=>[-values.length-weights.length]}});
        const cap = sheet.setMaterial([id],9).toMaterialGroups().get(9)!;
        expect(cap.attributes.slot.array.every(v=>v===-2)).toBe(true);
        verify(cap);
    });

    it("uses the source triangle for non-affine channels and resolves missing operands and categorical cuts explicitly",()=>{
        const a = paint(new BoxGeometry(2,2,2)), b = new BoxGeometry(1,1,3);
        const mark = new Float32Array(a.vertexCount); mark[19] = 1;
        a.setAttribute("mark",new BufferAttribute(mark,1));
        const tool = editable(b), solid = editable(a);
        expect(()=>solid.boolean(tool,"subtract")).toThrow("interpolate.color");
        const result = solid.boolean(tool,"subtract",{interpolate:{
            color:({position:p,values})=>values.length ? null : [(1-p.x)/2,(1+p.x)/2,0],
            uv1:({position:p,values})=>values.length ? null : [p.x+2*p.y,2*p.x-p.y],
            pair:({position:p,values})=>values.length ? null : [Math.round(100+80*p.x),Math.round(110+100*p.y)],
            mark:({values,weights,sourceMesh})=>{
                if (sourceMesh===1) { expect(values.length+weights.length).toBe(0); return [-1]; }
                return [values.reduce((sum,v,i)=>sum+v[0]*weights[i],0)];
            }
        }}).toGeometry();
        verify(result,1);
        const r = result.attributes;
        expect(r.mark.array.some(x=>x===-1)).toBe(true);
        for (let i=0;i<result.vertexCount;i++) if (!r.sourceMesh.getX(i) && r.sourceFaceId.getX(i)===4)
            expect(r.mark.getX(i)).toBeCloseTo(Math.max(0,(r.position.getX(i)-r.position.getY(i))/2),6);
        const label = (g:BufferGeometry)=>editable(g.setAttribute("label",new BufferAttribute(Uint16Array.from({length:g.vertexCount},(_,i)=>i),1)));
        const left = label(new BoxGeometry(2,2,2)), right = label(new BoxGeometry(1,1,3));
        expect(()=>left.boolean(right,"subtract")).toThrow("ambiguous label");
        expect(()=>left.boolean(right,"subtract",{interpolate:{label:()=>[1,2]}})).toThrow("1 raw components");
        expect(()=>left.boolean(right,"subtract",{interpolate:{label:()=>[65536]}})).toThrow("invalid label");
        expect(()=>solid.boolean(editable(b.setAttribute("mark",new BufferAttribute(new Uint8Array(b.vertexCount),1))),"union")).toThrow("incompatible mark");
        const chosen = left.boolean(right,"subtract",{interpolate:{label:({sourceMesh})=>[sourceMesh!+5]}}).toGeometry();
        for (let i=0;i<chosen.vertexCount;i++) expect(chosen.attributes.label.getX(i)).toBe(5+chosen.attributes.sourceMesh.getX(i));
        expect(left.faceCount).toBe(6);
    });

    it("preserves the original piecewise field inside output triangles across offset cuts",()=>{
        const box = new BoxGeometry(2,2,2), mark = new Float32Array(box.vertexCount);
        mark[19] = 1;
        box.setAttribute("mark",new BufferAttribute(mark,1));
        for (let i=16;i<20;i++) box.attributes.uv.array[i*2] = mark[i];
        const solid = editable(box);
        for (const [dx,dy] of [[0,0],[0.25,0.125],[-0.25,0.25],[0.25,-0.3]]) {
            const tool = new BoxGeometry(1,0.75,3).translate(dx,dy,0);
            tool.setAttribute("mark",new BufferAttribute(new Float32Array(tool.vertexCount),1));
            const result = solid.boolean(editable(tool),"subtract");
            expect(result.isClosed).toBe(true);
            const g = result.toGeometry(), r = g.attributes, idx = g.index!.array;
            let samples = 0;
            for (let i=0;i<idx.length;i+=3) {
                if (r.sourceMesh.getX(idx[i]) || r.sourceFaceId.getX(idx[i])!==4) continue;
                let x = 0, y = 0, value = 0, uv = 0;
                for (let j=i;j<i+3;j++) {
                    const k = idx[j];
                    x += r.position.getX(k)/3; y += r.position.getY(k)/3;
                    value += r.mark.getX(k)/3; uv += r.uv.getX(k)/3;
                }
                expect(value).toBeCloseTo(Math.max(0,(x-y)/2),6);
                expect(uv).toBeCloseTo(Math.max(0,(x-y)/2),6);
                samples++;
            }
            expect(samples>0).toBe(true);
        }
    });

    it("keeps the gradient and the open cut on the GPU after a second Boolean",async ()=>{
        const a = editable(paint(new BoxGeometry(2,2,2))), b = editable(paint(new BoxGeometry(1,1,3)));
        const cut = a.boolean(b,"subtract");
        verify(cut.toGeometry(),1);
        const other = paint(new BoxGeometry(1.5,1.5,3));
        const color = other.attributes.color; other.deleteAttribute("color").setAttribute("color",color);
        const g = cut.boolean(editable(other),"intersect").toGeometry();
        verify(g,2);
        expect(JSON.stringify(auditGeometry(g).issues)).toBe("{}");
        const scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,0.01,20);
        camera.position.set(0,0,6);
        scene.add(new Mesh(g,new MeshBasicMaterial({vertexColors:true})));
        const renderer = new Renderer({width:128,height:128,upscaler:"off",present:false});
        try {
            renderer.render(scene,camera);
            const shot = await renderer.outputTexture.read(), bytes = new Uint8Array(shot.data);
            const sample = (x:number)=>bytes.slice(64*shot.rowPitch+4*x,64*shot.rowPitch+4*x+3);
            const left = sample(23), right = sample(104);
            expect(left[0] > left[1]+32).toBe(true);
            expect(right[1] > right[0]+32).toBe(true);
            expect(sample(64)[0]+sample(64)[1]).toBe(0);
        } finally { renderer.dispose(); }
    });
});
