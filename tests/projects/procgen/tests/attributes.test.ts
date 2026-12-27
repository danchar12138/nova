import { BoxGeometry, BufferAttribute, BufferGeometry, DataTexture, EditableMesh, extrude, mergeGeometries, Mesh, MeshBasicMaterial,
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
    it("requires an explicit resolution of custom values at a dissolved seam",()=>{
        const g = paint(EditableMesh.extrude(square,1,{holes:[hole]}).toGeometry());
        const input = EditableMesh.fromGeometry(g), ids = input.coplanarFaces(0);
        verify(input.dissolveFaces(ids).mesh.toGeometry());
        const samples = input.toGeometry();
        samples.setAttribute("label",new BufferAttribute(samples.attributes.faceId.array.slice(),1));
        const edit = EditableMesh.fromGeometry(samples);
        expect(()=>edit.dissolveFaces(ids)).toThrow("ambiguous label");
        const {mesh,faceId} = edit.dissolveFaces(ids,{materialId:9,interpolate:{label:()=>[33]}});
        expect(mesh.toMaterialGroups().get(9)!.attributes.label.array.every(v=>v===33)).toBe(true);
        edit.setMaterial([ids[0]],24);
        expect(mesh.face(faceId).materialId).toBe(9);
    });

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

    it("distinguishes UV rounding from cut degeneracy and permits a full precision retry on either snapshot path",()=>{
        const cut = (x:number)=>EditableMesh.extrude([[x,-.25],[x+.5,-.25],[x+.5,.25],[x,.25]],2);
        const first = EditableMesh.extrude(square,.5).setMaterial([0],7).boolean(cut(-.5),"subtract");
        expect(first.toGeometry({requireUvArea:true}).uvPrecision.collapsed).toBe(0);
        const plate = first.boolean(cut(2**-24),"subtract"), raw = plate.toGeometry();
        const report = raw.uvPrecision;
        expect(report.degenerate).toBe(0);
        expect(report.collapsed).toBeGreaterThan(0);
        expect(report.collapsed).toBe(auditGeometry(raw).issues.collapsedUv!.count);
        expect(report.first!.triangle).toBe(auditGeometry(raw).issues.collapsedUv!.first);
        expect(report.first!.faceId).toBe(raw.attributes.faceId.getX(raw.index!.array[3*report.first!.triangle]));
        expect(()=>plate.toGeometry({requireUvArea:true})).toThrow("UV0 collapsed");
        const mapUv = ({u,v}:{u:number;v:number})=>[u-1,v-1] as const;
        const restored = plate.toGeometry({mapUv,requireUvArea:true});
        expect(restored.uvPrecision.first).toBe(undefined);
        expect(restored.attributes.position.array).toEqual(raw.attributes.position.array);
        expect(restored.index!.array).toEqual(raw.index!.array);
        expect(auditGeometry(restored).issues.collapsedUv).toBe(undefined);
        expect(plate.toGeometry().attributes.uv.array).toEqual(raw.attributes.uv.array);
        const split = plate.toMaterialGroups({mapUv,requireUvArea:true});
        expect(split.size).toBe(2);
        for (const part of split.values()) {
            expect(part.uvPrecision.first).toBe(undefined);
            for (let i = 0; i < part.vertexCount; i++) {
                const face = part.attributes.faceId.getX(i), v = 3*face+i%3;
                expect(part.attributes.uv.getX(i)).toBe(restored.attributes.uv.getX(v));
                expect(part.attributes.uv.getY(i)).toBe(restored.attributes.uv.getY(v));
            }
        }
    });

    it("separates mirrored charts from sign changes and rejects malformed or singular project mappings",()=>{
        const tri = EditableMesh.extrude([[0,0],[1,0],[0,1]],1);
        const e = 2**-23;
        const flip = ({faceId,u,v}:{faceId:number;u:number;v:number})=>faceId ? null :
            [1+e*(1.51*u+1.49*v),1+e*(1.49*u+.51*v)] as const;
        const snapshot = tri.toGeometry({mapUv:flip});
        expect(snapshot.uvPrecision.flipped).toBe(1);
        expect(snapshot.uvPrecision.degenerate).toBe(0);
        expect(snapshot.uvPrecision.first!.issue).toBe("flipped");
        expect(()=>tri.toMaterialGroups({mapUv:flip,requireUvArea:true})).toThrow("UV0 flipped");
        expect(()=>tri.toGeometry({mapUv:()=>[0,0],requireUvArea:true})).toThrow("degenerate");
        expect(()=>tri.toGeometry({mapUv:()=>[0,NaN]})).toThrow("finite pair");
        expect(()=>tri.toGeometry({mapUv:()=>[1e60,0]})).toThrow("float32");
        const input = editable(new BoxGeometry()), before = input.toGeometry();
        const mirrored = input.toGeometry({mapUv:({u,v,position,faceId})=>{
            position.set(100,100,100);
            return faceId === 4 ? [-u,v] : null;
        },requireUvArea:true});
        expect(mirrored.attributes.position.array).toEqual(before.attributes.position.array);
        expect(mirrored.uvPrecision.first).toBe(undefined);
        for (let i = 0; i < mirrored.vertexCount; i++) {
            const sign = mirrored.attributes.faceId.getX(i) === 4 ? -1 : 1;
            expect(mirrored.attributes.tangent.array[4*i+3]).toBe(sign*before.attributes.tangent.array[4*i+3]);
        }
    });

    it("derives tangent frames from exact UV and XYZ differences before narrow Boolean features round away",()=>{
        const tool = (x:number)=>editable(new BoxGeometry(.5,.5,2).translate(x+.25,0,0));
        const plate = editable(new BoxGeometry(2,2,.5)).boolean(tool(-.5),"subtract").boolean(tool(2**-24),"subtract");
        const g = plate.toGeometry(), ref = plate.toGeometry({mapUv:({u,v})=>[u-.5,v-.5],requireUvArea:true});
        expect(g.uvPrecision.collapsed).toBeGreaterThan(0);
        expect(ref.uvPrecision.collapsed).toBe(0);
        const a = g.attributes, b = ref.attributes;
        let checked = 0;
        for (let i=0; i<g.vertexCount; i++) {
            if (Math.abs(a.normal.getZ(i)) !== 1) continue;
            // Both caps use U along local +/-X. Rounding a narrow V before differentiating can rotate T by 45 degrees.
            expect(a.tangent.getX(i)).toBeCloseTo(a.normal.getZ(i),5);
            expect(a.tangent.getY(i)).toBeCloseTo(0,5);
            expect(a.tangent.getX(i)).toBeCloseTo(b.tangent.getX(i),5);
            checked++;
        }
        expect(checked).toBeGreaterThan(30);
        const unit = new BoxGeometry();
        for (const size of [1e-12,1e-6,1e6]) {
            const mini = new BoxGeometry(size,size,size);
            expect(Array.from(mini.attributes.tangent.array)).toEqual(Array.from(unit.attributes.tangent.array));
        }
        const positions = Float64Array.from(unit.attributes.position.array), uvs = Float64Array.from(unit.attributes.uv.array);
        unit.computeTangents({positions,uvs});
        uvs[1] += .001;
        expect(()=>unit.computeTangents({positions,uvs})).toThrow("mismatch");
        expect(()=>unit.computeTangents({positions:positions.subarray(3),uvs})).toThrow("matching");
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
        const pair = solid.prepareBoolean(tool), raw = pair.solve("subtract");
        expect(raw.volume).toBeCloseTo(6);
        expect(pair.first.parents.length).toBe(12);
        expect(()=>pair.assemble(raw)).toThrow("interpolate.color");
        const result = pair.assemble(raw,{interpolate:{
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

    it("recovers the reference GPU texture after two cuts by rebasing repeat tiles before packing",async ()=>{
        const tile = 2**24;
        const panel = (offset:number)=>{
            const g = EditableMesh.extrude(square,.5).setMaterial([0],42).toGeometry();
            // Original cap corners at 0 and 2 remain exact. New samples inside the face do not.
            for (let i=0; i<8; i++) g.attributes.uv.array[i] += offset;
            const tool = (x:number)=>EditableMesh.extrude([[x,-.25],[x+.5,-.25],[x+.5,.25],[x,.25]],1);
            return editable(g).boolean(tool(-.75),"subtract").boolean(tool(.25),"subtract");
        };
        const shifted = panel(tile), raw = shifted.toGeometry();
        expect(raw.uvPrecision.collapsed).toBeGreaterThan(0);
        const fixed = shifted.toGeometry({mapUv:({u,v,materialId})=>materialId===42 ? [u-tile,v-tile] : null,requireUvArea:true});
        const data = new Uint8Array(8*8*4);
        for (let i=0; i<64; i++) data.set((i%2 ^ (i>>3)%2) ? [35,170,255,255] : [235,55,20,255],i*4);
        const map = new DataTexture(data,8,8);
        map.minFilter = map.magFilter = "nearest";
        const scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,.05,5);
        const mesh = new Mesh(raw,new MeshBasicMaterial({map})); scene.add(mesh); camera.position.z = 3;
        const renderer = new Renderer({width:128,height:128,upscaler:"off",present:false});
        renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
        const render = async (g:BufferGeometry)=>{
            mesh.geometry = g; renderer.render(scene,camera);
            const image = await renderer.outputTexture.read(), bytes = new Uint8Array(image.data);
            const samples:number[] = [];
            for (let y=4; y<128; y+=8) for (let x=4; x<128; x+=8) {
                const i = image.rowPitch*y+4*x;
                samples.push(Math.sign(bytes[i]-bytes[i+2]));
            }
            return samples;
        };
        try {
            const reference = await render(panel(0).toGeometry()), lost = await render(raw);
            expect(new Set(reference).size).toBe(3);
            expect(reference.filter((v,i)=>v!==lost[i]).length).toBeGreaterThan(80);
            expect(await render(fixed)).toEqual(reference);
        } finally { renderer.dispose(); }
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
