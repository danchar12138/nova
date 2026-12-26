import { native } from "nova-native";
import { BufferUsage, createBuffer, BufferAttribute, BufferGeometry, GpuGeometryCache, Mesh, MeshSurfaceSampler, Raycaster, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("local edits > disjoint updates survive shared owners, lagging caches and full refresh", async () => {
    const p = new BufferAttribute(new Float32Array(36), 3);
    const uv = new BufferAttribute(new Uint16Array(24), 2, true);
    const a = new BufferGeometry().setAttribute("position", p).setAttribute("uv", uv);
    const b = new BufferGeometry().setAttribute("position", p);
    const cache = new GpuGeometryCache(), late = new GpuGeometryCache(), fresh = new GpuGeometryCache();
    try {
        const first = cache.getGeometry(a), other = cache.getGeometry(b), old = late.getGeometry(a);
        const raw = cache.getAttributeBuffer(a, "position");
        const before = cache.uploadedBytes, delayed = late.uploadedBytes;
        p.setXYZ(2, 1, 2, 3).markUpdated(2);
        uv.array.set([32768, 65535, 123, 0], 4); uv.markUpdated(2, 2);
        const changed = cache.getGeometry(a);
        expect(changed.vertices === first.vertices && changed.indices === first.indices).toBe(true);
        expect(cache.uploadedBytes - before).toBe(12 + 2*8);
        p.setXYZ(11, -1, 0, 1).markUpdated(11);
        const last = cache.getGeometry(a), lagged = late.getGeometry(a);
        expect(lagged.vertices === old.vertices).toBe(true);
        expect(late.uploadedBytes - delayed).toBe(2*12 + 2*8);
        expect(cache.getGeometry(b).vertices === other.vertices).toBe(true);
        expect(cache.getAttributeBuffer(a, "position") === raw).toBe(true);
        expect(cache.uploadedBytes - before).toBe(4*12 + 2*8 + 24);
        const reference = Array.from(new Uint8Array(await fresh.getGeometry(a).vertices.read()));
        for (const v of [lagged.vertices, last.vertices]) expect(Array.from(new Uint8Array(await v.read()))).toEqual(reference);
        expect(Array.from(new Float32Array(await raw.read()))).toEqual(Array.from(p.array));
        expect(new Float32Array(await other.vertices.read(11 * 64, 4))[0]).toBe(-1);
        for (let i = 0; i < 33; i++) {
            p.setXYZ(i % 12, i, 0, 0).markUpdated(i % 12);
            cache.getGeometry(a);
        }
        expect(last.vertices.disposed).toBe(false);
        const resumed = late.getGeometry(a);
        expect(resumed.vertices === lagged.vertices).toBe(true);
        expect(Array.from(new Uint8Array(await resumed.vertices.read()))).toEqual(Array.from(new Uint8Array(await last.vertices.read())));
        p.array[0] = 100; p.needsUpdate = true;
        p.setXYZ(9, 200, 0, 0).markUpdated(9);
        expect(new Float32Array(await late.getGeometry(a).vertices.read())[0]).toBe(100);
        expect(resumed.vertices.disposed).toBe(true);
    } finally { cache.dispose(); late.dispose(); fresh.dispose(); }
});

it("local edits > raw unaligned views preserve neighbors and zero padding", async () => {
    const cache = new GpuGeometryCache();
    const bytes = Uint8Array.of(255, 1,2,3,4,5,6,7,8,9, 255);
    const rgb = new BufferAttribute(bytes.subarray(1,10), 3, true);
    const g = new BufferGeometry().setAttribute("position", new BufferAttribute(new Float32Array(9),3)).setAttribute("color", rgb);
    try {
        const raw = cache.getAttributeBuffer(g, "color");
        const before = cache.uploadedBytes;
        rgb.array[3] = 42; rgb.markUpdated(1);
        expect(cache.getAttributeBuffer(g, "color") === raw).toBe(true);
        expect(cache.uploadedBytes - before).toBe(8);
        expect(Array.from(new Uint8Array(await raw.read()))).toEqual([1,2,3,42,5,6,7,8,9,0,0,0]);
        rgb.array[8] = 77; rgb.markUpdated(2);
        expect(cache.getAttributeBuffer(g, "color") === raw).toBe(true);
        expect(Array.from(new Uint8Array(await raw.read()))).toEqual([1,2,3,42,5,6,7,8,77,0,0,0]);
        expect(cache.uploadedBytes - before).toBe(16);
    } finally { cache.dispose(); }
});

it("local edits > validate all changed indices before writes, refresh picking and reject stale samples", async () => {
    const cache = new GpuGeometryCache();
    const p = new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0, 0,2,0), 3);
    const g = new BufferGeometry().setAttribute("position",p).setIndex([0,1,2]);
    const mesh = new Mesh(g), ray = new Raycaster(new Vector3(-0.5,0.25,2));
    const sampler = new MeshSurfaceSampler(g);
    g.computeBoundingSphere(); g.polygonTriangles = Uint32Array.of(1);
    try {
        const gpu = cache.getGeometry(g), initial = cache.uploadedBytes, version = g.version;
        for (const [start,count] of [[0,0],[-1,1],[2,3],[0.5,1],[0,NaN]] as const)
            expect(() => p.markUpdated(start,count)).toThrow("item range");
        expect(g.version).toBe(version);
        expect(ray.intersectObject(mesh).length).toBe(0);
        p.setXYZ(0,-2,0,0).markUpdated(0);
        g.index!.array[2] = 9; g.index!.markUpdated(2);
        expect(g.boundingSphere).toBe(null);
        expect(g.polygonTriangles).toBe(undefined);
        expect(() => cache.getGeometry(g)).toThrow("invalid vertex");
        expect(cache.uploadedBytes).toBe(initial);
        expect(new Float32Array(await gpu.vertices.read())[0]).toBe(0);
        g.index!.array[2] = 3; g.index!.markUpdated(2);
        const fixed = cache.getGeometry(g);
        expect(fixed.vertices === gpu.vertices && fixed.indices === gpu.indices).toBe(true);
        expect(cache.uploadedBytes - initial).toBe(12 + 4);
        expect(new Uint32Array(await fixed.indices.read())[2]).toBe(3);
        expect(new Float32Array(await fixed.vertices.read())[0]).toBe(-2);
        expect(ray.intersectObject(mesh).length).toBe(1);
        expect(() => sampler.sample(0,0.2,0.3)).toThrow("rebuild");
    } finally { cache.dispose(); }
});

it("local edits > exact bounds match a fresh scan after extremes move, shrink and cross blocks", () => {
    const count = 8195;
    const p = new BufferAttribute(Float32Array.from({ length: count * 3 }, (_, i) => Math.sin(i * 2.7) * 13), 3);
    const g = new BufferGeometry().setAttribute("position", p);
    function compare() {
        const copy = new BufferGeometry().setAttribute("position", p.clone());
        const a = g.computeBoundingSphere(), b = copy.computeBoundingSphere();
        expect(a.radius).toBe(b.radius);
        expect(a.center.toArray()).toEqual(b.center.toArray());
        expect(g.boundingBox!.min.toArray()).toEqual(copy.boundingBox!.min.toArray());
        expect(g.boundingBox!.max.toArray()).toEqual(copy.boundingBox!.max.toArray());
    }
    compare();
    for (const i of [0, 511, 512, 7123, count-1]) {
        p.setXYZ(i, 100, -500, 10).markUpdated(i); compare();
        p.setXYZ(i, 0, 0, 0).markUpdated(i); compare();
    }
    p.setXYZ(511, 100, 0, 0).setXYZ(512, 0, -200, 0).markUpdated(511, 2); compare();
    for (let i = 0; i < 45; i++) p.setXYZ(i*177, i+500, -i, 2).markUpdated(i*177);
    compare();
    g.translate(-400,40,300); p.setXYZ(7,50,70,10).markUpdated(7); compare();
});

it("local edits > custom draws share a previous pose until commit and reset on topology change", async () => {
    const p = new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0), 3);
    const g = new BufferGeometry().setAttribute("position", p).setIndex([0,1,2]);
    const cache = new GpuGeometryCache();
    try {
        expect(cache.getGeometry(g, true).prevVertices).toBe(undefined);
        p.setXYZ(0,1,2,3).markUpdated(0);
        const a = cache.getGeometry(g, true);
        p.setXYZ(0,4,5,6).setXYZ(1,7,8,9).markUpdated(0,2);
        const b = cache.getGeometry(g, true);
        expect(a.prevVertices === b.prevVertices).toBe(true);
        async function positions() { return Array.from(new Float32Array(await b.prevVertices!.read())); }
        expect(await positions()).toEqual([0,0,0,0, 1,0,0,0, 0,1,0,0]);
        expect(cache.historyVertices).toBe(3);
        cache.commitMotion(); cache.commitMotion();
        expect(cache.historyVertices).toBe(5);
        expect(await positions()).toEqual([4,5,6,0, 7,8,9,0, 0,1,0,0]);
        p.setXYZ(2, 10,11,12).markUpdated(2); cache.getGeometry(g, true);
        g.index!.array.set([1,0,2]); g.index!.markUpdated(0,2);
        expect(cache.getGeometry(g, true).prevVertices).toBe(undefined);
        expect(b.prevVertices!.disposed).toBe(true);
        cache.commitMotion();
        expect(cache.historyVertices).toBe(5);
        p.setXYZ(1, 10,0,0); p.needsUpdate = true;
        const c = cache.getGeometry(g, true);
        expect(new Float32Array(await c.prevVertices!.read())[4]).toBe(7);
        const prior = c.prevVertices!;
        cache.resetMotion(); cache.commitMotion();
        expect(prior.disposed).toBe(true);
        expect(cache.getGeometry(g).prevVertices).toBe(undefined);
        expect(c.vertices.disposed).toBe(false);
        p.setXYZ(1, 11,0,0).markUpdated(1);
        const next = cache.getGeometry(g, true).prevVertices!;
        cache.release(g); cache.commitMotion();
        expect(next.disposed).toBe(true);
    } finally { cache.dispose(); }
});

it("local edits > packed bounds agree with independent XYZ scans including offset views and incomplete blocks", () => {
    const count = 8195, raw = new Float32Array(count*3+5).fill(1e30);
    const values = raw.subarray(2,2+3*count);
    for (let i=0;i<values.length;i++) values[i] = Math.cos(i*3.03)*(i%19);
    for (const size of [1,3,4,5,48,512,count+1]) {
        const length = 6*Math.ceil(count/size), result = new Float64Array(length+2).fill(77);
        native.geometryBlockBounds(values,size,result.subarray(1,1+length));
        const reference = [77];
        for (let base=0;base<count;base+=size) {
            const points = values.subarray(base*3,(base+size)*3);
            const axes = [0,1,2].map(k=>points.filter((_,i)=>i%3===k));
            reference.push(...axes.map(v=>Math.min(...v)),...axes.map(v=>Math.max(...v)));
        }
        reference.push(77);
        expect(Array.from(result)).toEqual(reference);
    }
    const g = new BufferGeometry().setAttribute("position",new BufferAttribute(values,3));
    const p = g.attributes.position;
    const check = () => {
        const sphere = g.computeBoundingSphere(), box = g.computeBoundingBox();
        const axes = [0,1,2].map(k=>values.filter((_,i)=>i%3===k));
        expect(box.min.toArray()).toEqual(axes.map(v=>Math.min(...v)));
        expect(box.max.toArray()).toEqual(axes.map(v=>Math.max(...v)));
        let farthest=0;
        for (let i=0;i<count;i++) {
            const x = p.getX(i)-sphere.center.x, y = p.getY(i)-sphere.center.y, z = p.getZ(i)-sphere.center.z;
            farthest = Math.max(farthest,x*x+y*y+z*z);
        }
        expect(sphere.radius).toBe(Math.sqrt(farthest));
    };
    check(); p.setXYZ(513,400,-7,22).markUpdated(513); check();
    p.setXYZ(count-1,0,NaN,0).markUpdated(count-1);
    expect(()=>g.computeBoundingSphere()).toThrow("non-finite");
    p.setXYZ(count-1,4,-100,3).markUpdated(count-1); check();
});

it("local edits > native grouping rejects malformed buffers and preserves the input on overlap", () => {
    const p = Float32Array.of(10,0,0, 11,0,0, 10,1,0, -2,0,0, -1,0,0, -2,1,0), indices = Uint32Array.of(0,1,2,3,4,5,0,1,2);
    const source = Array.from(p), order = new Uint32Array(3);
    const domain = Float32Array.of(-2,0,0,11,1,0), keys = new Uint32Array(3);
    native.geometryTriangleKeys(p,indices.subarray(0,3),domain,keys.subarray(0,1));
    native.geometryTriangleKeys(p,indices.subarray(3),domain,keys.subarray(1));
    expect(keys[0]).toBe(keys[2]); expect(keys[0]).toBeGreaterThan(keys[1]!);
    expect(()=>native.geometryTriangleKeys(p,indices,domain.subarray(0,5),keys)).toThrow("six");
    expect(()=>native.geometryTriangleKeys(p,indices,domain,domain.subarray(0,3))).toThrow("overlap");
    domain[3] = -3; expect(()=>native.geometryTriangleKeys(p,indices,domain,keys)).toThrow("ordered");
    domain[3] = 11;
    native.geometryTriangleOrder(p,indices,order); expect(Array.from(order)).toEqual([1,0,2]);
    expect(()=>native.geometryTriangleOrder(p,Uint32Array.of(0,1,6),order.subarray(0,1))).toThrow("index");
    expect(()=>native.geometryTriangleOrder(p,indices,p.subarray(0,3))).toThrow("overlap");
    expect(()=>native.geometryBlockBounds(p,6,p.subarray(1,13))).toThrow("overlap");
    expect(()=>native.geometryBlockBounds(p,0,new Float64Array(6))).toThrow("positive");
    expect(()=>native.geometryBlockBounds(p,5,new Float64Array(6))).toThrow("six");
    expect(Array.from(p)).toEqual(source);
    p[7] = Infinity;
    expect(()=>native.geometryTriangleKeys(p,indices,domain,keys)).toThrow("non-finite");
    expect(()=>native.geometryBlockBounds(p,6,new Float64Array(6))).toThrow("non-finite");
    expect(()=>native.geometryTriangleOrder(p,indices,order)).toThrow("non-finite");
});

it("local edits > unaligned vertex streams preserve float bits and reject overlap before writes", () => {
    const n = 17;
    function stream(bytes: number) { return new Uint8Array(bytes+2).fill(0xa5).subarray(1,bytes+1); }
    const packed = stream(n*64), pos = stream(n*12), normal = stream(n*12), uv = stream(n*8), uv1 = stream(n*8);
    const tangent = stream(n*16), color = stream(n*16), empty = new Uint8Array(0);
    const src = new DataView(packed.buffer,1), rgba = new DataView(color.buffer,1);
    for (let i=0;i<n;i++) {
        for(let k=0;k<14;k++) src.setUint32(i*64+k*4,k>=8 && k<12 ? (k%2)*0x80000000 : 0x7fa00000+i*16+k,true);
        for(let k=0;k<4;k++) src.setUint16(i*64+56+k*2,0x3c00+i*4+k,true);
    }
    const unpack = (c:Uint8Array) => native.geometryUnpackVertices(packed,pos,normal,uv,uv1,tangent,c);
    expect(unpack(color)).toBe(false);
    // The baked/readback integration test covers all binary16 patterns. Check offsets and channel order here.
    for (let i=0;i<n*4;i++) expect(rgba.getFloat32(i*4,true)).toBe(1+i/1024);
    for (const [dst,start,width] of [[pos,0,12],[normal,12,12],[uv,24,8],[uv1,48,8],[tangent,32,16]] as const) {
        for(let i=0;i<dst.length;i++) if(dst[i]!==packed[Math.floor(i/width)*64+start+i%width]) throw new Error(`changed bits at ${start}, ${i}`);
    }
    src.setUint32((n-1)*64+44,1,true);
    expect(unpack(empty)).toBe(true);
    expect(native.geometryUnpackVertices(empty,empty,empty,empty,empty,empty,empty)).toBe(false);
    pos.fill(42);
    expect(()=>unpack(tangent)).toThrow("overlap");
    expect(()=>unpack(packed.subarray(5,5+color.length))).toThrow("overlap");
    expect(()=>unpack(color.subarray(1))).toThrow("matching");
    expect(pos.every(v=>v===42)).toBe(true);
    const index = stream(12), next = stream(12);
    expect(native.geometryUpdateIndices(next,index)).toBe(false);
    next[11] = 9;
    expect(native.geometryUpdateIndices(next,index)).toBe(true);
    expect(index[11]).toBe(9);
    expect(()=>native.geometryUpdateIndices(index,index)).toThrow("overlap");
    expect(()=>native.geometryUpdateIndices(next.subarray(1),index)).toThrow("equal");
    for (const v of [packed,pos,normal,uv,uv1,tangent,color,index,next]) {
        const bytes = new Uint8Array(v.buffer);
        expect([bytes[0],bytes[bytes.length-1]]).toEqual([0xa5,0xa5]);
    }
});

it("local edits > project range queries do not consume history or expose mutable cache state", () => {
    const p = new BufferAttribute(new Uint16Array(1030),1), start = p.version;
    p.markUpdated(253,4,257);
    const mid = p.version;
    expect(p.changesSince(mid)).toEqual([]);
    const early = p.changesSince(start)!;
    expect(early).toEqual([253,510,767,1024].map(start=>({start,count:1})));
    early[0]!.start = 0; early.length = 1;
    p.markUpdated(509,259);
    expect(p.changesSince(start)).toEqual([{start:253,count:1},{start:509,count:259},{start:1024,count:1}]);
    expect(p.changesSince(mid)).toEqual([{start:509,count:259}]);
    for (const v of [NaN,0.5,-1,Infinity,p.version+1]) expect(p.changesSince(v)).toBe(null);
    p.needsUpdate=true;
    const full = p.version;
    p.markUpdated(0,p.count); p.markUpdated(512);
    expect(p.changesSince(mid)).toBe(null);
    expect(p.changesSince(full)).toEqual([{start:0,count:p.count}]);
    expect(p.changesSince(full+1)).toEqual([{start:512,count:1}]);
});

it("local edits > worker boundaries preserve exact packed bits, sorted runs, tails and unchanged channels", () => {
    const count = 32769;
    const bytes = (width:number) => new Uint8Array(count*width+2).fill(0,1).subarray(1,-1);
    const packed = bytes(64), p = bytes(12), n = bytes(12), uv = bytes(8), uv1 = bytes(8), t = bytes(16), c = bytes(16);
    const update = () => native.geometryUpdateVertices(packed,p,n,uv,uv1,t,c);
    const src = new DataView(packed.buffer,1);
    expect(update()).toEqual([0]);
    src.setUint32(1023*64,0x7fc00001,true);
    src.setUint32(1024*64,0x80000000,true);
    src.setUint32(8191*64,0x7fc00002,true);
    src.setUint32(8192*64,0x3f800000,true);
    src.setUint32(16384*64+48,0x80000000,true);
    src.setUint32(32768*64+32,1,true);
    src.setUint16(32768*64+62,0x3800,true);
    expect(()=>native.geometryUpdateVertices(packed,p,n,uv,uv1,t,t)).toThrow("overlap");
    expect(()=>native.geometryUpdateVertices(packed,p,n,uv,uv1,t,c.subarray(1))).toThrow("matching");
    expect(p.every(v=>v===0)).toBe(true);
    expect(update()).toEqual([1,0,1023,1025,0,8191,8193,3,16384,16385,4,32768,32769,5,32768,32769]);
    expect(update()).toEqual([1]);
    expect(new DataView(c.buffer,1).getFloat32(count*16-4,true)).toBe(.5);
    expect(new DataView(p.buffer,1).getUint32(1023*12,true)).toBe(0x7fc00001);
    expect(new DataView(p.buffer,1).getUint32(1024*12,true)).toBe(0x80000000);
    expect(new DataView(uv1.buffer,1).getUint32(16384*8,true)).toBe(0x80000000);
    src.setUint32(32768*64+32,0x80000000,true);
    expect(update()).toEqual([0,4,32768,32769]);
    const raw = new BufferAttribute(new Uint32Array(2*count),1), incoming = new Uint32Array(2*count);
    incoming.fill(8,32763,32772); incoming.fill(1,65535);
    expect(raw.copyChanged(incoming)).toEqual([{start:32763,count:9},{start:65535,count:3}]);
    expect(raw.copyChanged(incoming)).toEqual([]);
    expect(raw.array.every((v,i)=>v===incoming[i])).toBe(true);
});

it("local edits > automatic range copies publish exact bits, skip holds and bound fragmented uploads", () => {
    const data = new Float32Array(3 * 16383), attr = new BufferAttribute(data, 3);
    const g = new BufferGeometry().setAttribute("position", attr);
    const cache = new GpuGeometryCache(), late = new GpuGeometryCache();
    try {
        cache.getGeometry(g); late.getGeometry(g);
        const before = cache.uploadedBytes, incoming = data.slice(0,-6);
        incoming[0] = 1; incoming[3*400+1] = 2; incoming[incoming.length-1] = -0;
        expect(attr.copyChanged(incoming, 1)).toEqual([{start:1,count:1},{start:401,count:1},{start:16381,count:1}]);
        expect(Object.is(attr.getZ(16381), -0)).toBe(true);
        const version = g.version;
        expect(attr.copyChanged(incoming, 1)).toEqual([]);
        expect(attr.copyChanged(new Float32Array(), attr.count)).toEqual([]);
        expect(g.version).toBe(version);
        expect(() => attr.copyChanged(data.subarray(0, 6), 1)).toThrow("overlap");
        expect(() => attr.copyChanged(new Float32Array(1))).toThrow("NV-GEOMETRY-0001");
        expect(() => attr.copyChanged(new Uint32Array(3))).toThrow("NV-GEOMETRY-0001");
        expect(() => attr.copyChanged(incoming, 3)).toThrow("NV-GEOMETRY-0001");
        expect(g.version).toBe(version);
        cache.getGeometry(g);
        expect(cache.uploadedBytes - before).toBe(3*12);
        expect(g.computeBoundingBox().max.y).toBe(2);
        for (let i = 0; i < 80; i++) incoming[i*3*173] = -i-2;
        const ranges = attr.copyChanged(incoming, 1);
        expect(ranges.length).toBe(80);
        let end = 0;
        for (const range of ranges) {
            expect(range.start >= end && range.count > 0).toBe(true);
            end = range.start + range.count;
        }
        expect(data.subarray(3, -3).every((x,i) => Object.is(x,incoming[i]))).toBe(true);
        expect(g.computeBoundingBox().min.x).toBe(-81);
        late.getGeometry(g);
        const selected = new Set([1,401,16381]);
        for (const r of ranges) for (let i=0;i<r.count;i++) selected.add(r.start+i);
        expect(late.uploadedBytes - before).toBe(12*selected.size);
        const shared = new Uint8Array(12);
        shared.set([1,2,3,4]);
        const color = new BufferAttribute(shared.subarray(4), 4, true);
        expect(color.copyChanged(shared.subarray(0,4), 1)).toEqual([{start:1,count:1}]);
        expect(Array.from(shared.subarray(8))).toEqual([1,2,3,4]);
        const tiled = new BufferAttribute(new Uint8Array(2051),1);
        const noise = new Uint8Array(tiled.count);
        for (let step=17; step<=32; step++) {
            for (let j=0; j<noise.length; j+=step) noise[j]++;
            const runs = tiled.copyChanged(noise);
            expect(runs.length).toBe(Math.ceil(noise.length/step));
            expect(runs.every((r,i)=>r.start===i*step && r.count===1)).toBe(true);
        }
        for (let j=0; j<noise.length; j+=2) noise[j]++;
        expect(tiled.copyChanged(noise)).toEqual([{start:0,count:noise.length}]);
        const bits = Uint32Array.of(0x7fc00011,0x7fc00022);
        const nan = new BufferAttribute(new Float32Array(2),1);
        nan.copyChanged(new Float32Array(bits.buffer));
        expect(Array.from(new Uint32Array(nan.array.buffer))).toEqual(Array.from(bits));
    } finally { cache.dispose(); late.dispose(); }
});

it("local edits > raw GPU fields compact overlapping intervals once and snapshot project writes in order", async () => {
    const cache = new GpuGeometryCache(), vertexCount = 9;
    const vertices = createBuffer({size:vertexCount*64, usage:BufferUsage.Storage|BufferUsage.CopyDst});
    const src = {vertices,vertexCount}, data = new Float32Array(16*vertexCount);
    for (let i=0;i<vertexCount;i++) {
        data.set([i,-i,2, 3,4,i, 6,i, 8,9,10,i, 12,i],i*16);
        if (i>0) new Uint16Array(data.buffer).set([0xc000,0x0001,0x7bff,0x8000],32*i+28);
    }
    try {
        vertices.write(data);
        const ranges = [{start:7,count:2},{start:1,count:2},{start:0,count:1},{start:6,count:2}];
        const channels = ["uv1","color","normal","position","uv","tangent"] as const;
        const pending = cache.readVertexChannels(src,{ranges,channels});
        ranges[0]!.start = 0;
        vertices.write(Float32Array.of(-12), 6*64);
        const another = cache.readVertexChannels(src,{ranges:[{start:1,count:1},{start:6,count:1}]});
        const reused = cache.readVertexChannels(src,{ranges:[{start:1,count:1},{start:6,count:2}]});
        const [a,b,c] = await Promise.all([pending,another,reused]);
        expect(b.rangeUploadBytes).toBe(16); expect(c.rangeUploadBytes).toBe(0);
        expect(Array.from(c.attributes.position!)).toEqual([1,-1,2,-12,-6,2,7,-7,2]);
        expect(a.ranges).toEqual([{start:0,count:3},{start:6,count:3}]);
        expect(a.vertexCount).toBe(6); expect(a.readbackBytes).toBe(6*72); expect(a.rangeUploadBytes).toBe(16);
        const ids = [0,1,2,6,7,8];
        for (const [key,first,width] of [["position",0,3],["normal",3,3],["uv",6,2],["tangent",8,4],["uv1",12,2]] as const)
            expect(Array.from(a.attributes[key]!)).toEqual(ids.flatMap(i=>Array.from(data.slice(i*16+first,i*16+first+width))));
        expect(Array.from(a.attributes.color!.slice(0,4))).toEqual([0,0,0,0]);
        expect(Array.from(a.attributes.color!.slice(4,7))).toEqual([-2,2**-24,65504]);
        expect(Object.is(a.attributes.color![7],-0)).toBe(true);
        expect(b.readbackBytes).toBe(24); expect(Array.from(b.attributes.position!)).toEqual([1,-1,2,-12,-6,2]);
        const bad = (p:Promise<unknown>)=>p.then(()=>false,e=>String(e).includes("NV-GEOMETRY-0001"));
        for (const selection of [{channels:[]},{channels:["uv","uv"]},{channels:["x"]},{ranges:[]},{range:[]},
            {ranges:[{start:0,count:1},{start:8,count:2}]},{ranges:[{start:1.5,count:1}]},{ranges:[{start:1,count:0}]}])
            expect(await bad(cache.readVertexChannels(src,selection as never))).toBe(true);
        expect(await bad(cache.readVertexChannels({vertices,vertexCount:10}))).toBe(true);
        expect((await cache.readVertexChannels(src)).attributes.position![18]).toBe(-12);
        vertices.dispose(); expect(await bad(cache.readVertexChannels(src))).toBe(true);
    } finally {cache.dispose();if (!vertices.disposed) vertices.dispose();}
});

it("local edits > compact vertex copies validate the entire batch and keep sparse uploads across revisions", async () => {
    const count = 3072, p = new BufferAttribute(new Float32Array(count*3),3), cache = new GpuGeometryCache(), late = new GpuGeometryCache();
    const g = new BufferGeometry().setAttribute("position",p);
    const runs = Array.from({length:256},(_,i)=>({start:i*12,count:1})), values = new Float32Array(3*runs.length);
    try {
        cache.getGeometry(g); late.getGeometry(g);
        for (const k of [1,2,3]) {
            values.fill(k);
            const version = p.version, before = cache.uploadedBytes;
            for (const tail of [{start:count,count:1},{start:0,count:1},{start:count-2,count:2}])
                expect(()=>p.copyChanged(values,[...runs.slice(0,-1),tail])).toThrow("NV-GEOMETRY-0001");
            expect(p.version).toBe(version); expect(p.getX(0)).toBe(k-1);
            expect(p.copyChanged(values,runs)).toEqual(runs);
            expect(p.copyChanged(values,runs)).toEqual([]); expect(p.version).toBe(version+1);
            cache.getGeometry(g); expect(cache.uploadedBytes-before).toBe(256*12);
        }
        const before = late.uploadedBytes, snapshot = await late.readVertexChannels(late.getGeometry(g));
        expect(late.uploadedBytes-before).toBe(256*12);
        expect(Array.from(snapshot.attributes.position!)).toEqual(Array.from(p.array));
    } finally { cache.dispose(); late.dispose(); }
});

it("local edits > delayed views, motion, indices and padded raw streams preserve every unedited gap", async () => {
    const count = 8193, n = 1025, p = new BufferAttribute(new Float32Array(count*3),3);
    const raw = new BufferAttribute(new Uint8Array(count+2).subarray(1,-1),1);
    const index = new BufferAttribute(Uint16Array.from({length:count},(_,i)=>i),1);
    const g = new BufferGeometry().setAttribute("position",p).setAttribute("custom",raw).setIndex(index);
    const fast = new GpuGeometryCache(), late = new GpuGeometryCache();
    try {
        const old = fast.getGeometry(g,true), delayed = late.getGeometry(g), stream = fast.getAttributeBuffer(g,"custom");
        const before = fast.uploadedBytes, later = late.uploadedBytes;
        g.computeBoundingBox();
        for (let i=n-1; i>=0; i--) {
            const j = i*8;
            p.setXYZ(j,i+1,0,0).markUpdated(j);
            raw.array[j] = i%251+1; raw.markUpdated(j);
        }
        expect(g.computeBoundingBox().max.x).toBe(n);
        const first = fast.getGeometry(g,true);
        expect(first.vertices === old.vertices).toBe(true);
        expect(fast.getAttributeBuffer(g,"custom") === stream).toBe(true);
        expect(fast.uploadedBytes-before).toBe(n*(12+4));
        expect(fast.rangeUploadBytes).toBe(n*8);
        const bytes = new Uint8Array(await stream.read());
        expect(bytes.length).toBe(count+3);
        expect(bytes.every((x,i)=>x===(raw.array[i]??0))).toBe(true);
        for (let i=0; i<n; i+=2) p.setXYZ(i*8,-i-1,0,0).markUpdated(i*8);
        const current = fast.getGeometry(g,true);
        expect(fast.uploadedBytes-before).toBe(n*16+513*12);
        expect(new Float32Array(await current.prevVertices!.read()).every(x=>x===0)).toBe(true);
        fast.commitMotion();
        expect(fast.historyVertices).toBe(count+n);
        expect(fast.rangeUploadBytes).toBe(2*n*8);
        expect(g.computeBoundingBox().max.x).toBe(n-1);
        expect(g.computeBoundingBox().min.x).toBe(-n);
        const history = new Float32Array(await current.prevVertices!.read());
        expect(history.every((x,i)=>x===(i%4===0?p.getX(i/4):0))).toBe(true);
        const resumed = late.getGeometry(g);
        expect(resumed.vertices===delayed.vertices).toBe(true);
        expect(late.uploadedBytes-later).toBe(n*12);
        for (const gpu of [current,resumed]) {
            const xyz = (await fast.readVertexChannels(gpu)).attributes.position!;
            expect(xyz.every((x,i)=>x===p.array[i])).toBe(true);
        }
        for (let i=0;i<count;i+=8) {
            index.array[i] = i+1; index.markUpdated(i);
            p.setXYZ(i,42,1,2).markUpdated(i);
        }
        const submitted = fast.uploadedBytes;
        expect(()=>fast.getGeometry(g,true)).toThrow("index 8192");
        expect(fast.uploadedBytes).toBe(submitted);
        index.array[count-1] = 0; index.markUpdated(count-1);
        const repaired = fast.getGeometry(g,true);
        expect(repaired.prevVertices).toBe(undefined);
        expect(fast.uploadedBytes-submitted).toBe(n*16);
        const indices = new Uint32Array(await repaired.indices.read());
        expect(indices.every((x,i)=>x===index.array[i])).toBe(true);
        const xyz = (await fast.readVertexChannels(repaired)).attributes.position!;
        expect(xyz.every((x,i)=>x===p.array[i])).toBe(true);
    } finally { fast.dispose(); late.dispose(); }
});

it("local edits > strided channel patches preserve project GPU fields across page boundaries and delayed views", async () => {
    const count = 1539, p = new BufferAttribute(new Float32Array(count*3),3);
    const normal = new BufferAttribute(new Int32Array(count*3),3,true), uv = new BufferAttribute(new Uint16Array(count*2),2,true);
    const uv1 = new BufferAttribute(new Float32Array(count*2),2), color = new BufferAttribute(new Uint8Array(count*4),4);
    const tangent = new BufferAttribute(new Float32Array(count*3),3);
    const g = new BufferGeometry().setAttribute("position",p).setAttribute("normal",normal).setAttribute("uv",uv)
        .setAttribute("uv1",uv1).setAttribute("tangent",tangent).setAttribute("color",color);
    const fast = new GpuGeometryCache(), late = new GpuGeometryCache(), fresh = new GpuGeometryCache();
    try {
        const version = g.version;
        for (const step of [0,-1,0.25,NaN,Infinity,769]) expect(()=>p.markUpdated(1,3,step)).toThrow("NV-GEOMETRY-0001");
        expect(g.version).toBe(version);
        const buffers = [fast,late].map(c=>c.getGeometry(g,true).vertices);
        for (const buffer of buffers) {
            buffer.write(Float32Array.of(123,456,789,21,22),257*64+12);
            buffer.write(Float32Array.of(99),258*64);
        }
        const before = fast.uploadedBytes;
        for (let i=1;i<count;i+=2) p.setXYZ(i,i,-i,0.5);
        p.markUpdated(1,769,2);
        expect(g.version).toBe(version+1);
        const first = fast.getGeometry(g,true);
        expect(fast.uploadedBytes-before).toBe(769*12);
        expect(fast.rangeUploadBytes).toBe(0);
        expect(new Float32Array(await first.prevVertices!.read(257*16,4))[0]).toBe(0);
        for (let i=0;i<count;i+=3) {
            normal.setXYZ(i,-2147483648,1073741824,0);
            uv.array.set([32768,65535],i*2);
            tangent.setXYZ(i,1,-1,2);
            color.array.set([i%255,128,255,0],i*4);
        }
        for (const channel of [normal,uv,tangent,color]) channel.markUpdated(0,513,3);
        uv1.array.fill(-0.75,2*255,2*1025); uv1.markUpdated(255,770);
        p.setXYZ(256,42,0,0).markUpdated(256);
        const reference = new Float32Array(await fresh.getGeometry(g).vertices.read());
        reference.set([123,456,789,21,22],257*16+3); reference[258*16] = 99;
        const bits = new Uint32Array(reference.buffer);
        for (const [i,c] of [fast,late].entries()) {
            const next = c.getGeometry(g,true); c.commitMotion();
            expect(next.vertices===buffers[i]).toBe(true);
            const current = new Uint32Array(await next.vertices.read());
            expect(current.every((word,j)=>word===bits[j])).toBe(true);
            const history = new Float32Array(await next.prevVertices!.read());
            expect(history.every((v,j)=>j%4===3 ? v===0 : v===reference[Math.floor(j/4)*16+j%4])).toBe(true);
        }
    } finally { fast.dispose(); late.dispose(); fresh.dispose(); }
});
