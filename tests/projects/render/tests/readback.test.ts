import { BakedGeometry, createTexture, encodeExrFloat, TextureUsage, BufferUsage, copyBuffer, createBuffer, nativeService, setReadbackCacheLimit } from "nova";
import { expect, it, waitFrames } from "nova/test";

const resources = () => nativeService("gpu.resources", {}) as Record<string, number>;
const usage = BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc;

it("exact graphics > concurrent readbacks preserve command order and independent snapshots across reuse and disposal", async () => {
    const limit = resources().readbackCacheLimitBuffers;
    expect(limit).toBeGreaterThan(1);
    const buffer = createBuffer({ size: 16, usage });
    function batch(count: number, base: number) {
        return Promise.all(Array.from({ length: count }, (_, i) => {
            const n = base + i;
            buffer.write(new Uint32Array([n, n + 1, n + 2, n + 3]));
            return buffer.read(4 * (i % 3), 8);
        }));
    }
    const first = await batch(limit + 3, 0);
    const before = resources();
    expect(before.idleReadbackBuffers).toBe(limit);
    expect(before.idleReadbackBytes).toBe(limit * 8);
    const pending = batch(limit, 1000);
    buffer.dispose();
    const second = await pending;
    const after = resources();
    expect(after.readbackReuses - before.readbackReuses).toBe(limit);
    expect(after.readbackAllocations).toBe(before.readbackAllocations);
    for (const [base, snapshots] of [[0, first], [1000, second]] as const) {
        snapshots.forEach((snapshot, i) => {
            const n = base + i + i % 3;
            expect(Array.from(new Uint32Array(snapshot))).toEqual([n, n + 1]);
        });
    }
});

it("exact graphics > storage transfers validate before detachment and isolate concurrent owners", async () => {
    const buffer = createBuffer({ size:16, usage });
    const storage = new ArrayBuffer(8), alias = new Uint8Array(storage,2,4);
    alias.fill(17);
    expect(() => buffer.readReusing(storage,9)).toThrow("exceed buffer capacity");
    expect(() => buffer.readReusing(new ArrayBuffer(0))).toThrow("nonempty fixed transferable");
    expect(() => buffer.readReusing(alias as unknown as ArrayBuffer)).toThrow("must be an ArrayBuffer");
    expect(Array.from(alias)).toEqual([17,17,17,17]);
    buffer.write(Uint32Array.of(1,2,3,4));
    const old = await buffer.read(0,8);
    const tail = buffer.readReusing(storage,8), mid = buffer.readReusing(old,4);
    expect([storage.byteLength,alias.byteLength,old.byteLength]).toEqual([0,0,0]);
    expect(() => buffer.readReusing(storage)).toThrow("nonempty fixed transferable");
    let current = await mid;
    expect(Array.from(new Uint32Array(current))).toEqual([2,3]);
    for (let i=0; i<24; ++i) {
        const previous = new Uint32Array(current);
        buffer.write(Uint32Array.of(i,100+i),4);
        const next = buffer.readReusing(current,4);
        if (i===23) buffer.dispose();
        current = await next;
        expect(previous.byteLength).toBe(0);
        expect(Array.from(new Uint32Array(current))).toEqual([i,100+i]);
    }
    expect(Array.from(new Uint32Array(await tail))).toEqual([3,4]);
    expect(() => buffer.readReusing(current)).toThrow("NV-HANDLE-0001");
    expect(current.byteLength).toBe(8);
});

it("exact graphics > staging cache bounds retained bytes and expires without more readbacks", async () => {
    const { readbackCacheLimitBytes: cap, readbackIdleFrames: lifetime } = resources();
    expect(lifetime).toBeGreaterThan(0);
    const size = cap / 4;
    const buffer = createBuffer({ size, usage });
    try {
        buffer.write(new Uint32Array([0x76543210]), size - 4);
        for (let i = 0; i < 2; ++i) {
            const snapshots = await Promise.all(Array.from({ length: 5 }, () => buffer.read()));
            for (const snapshot of snapshots) expect(new Uint32Array(snapshot, size - 4)[0]).toBe(0x76543210);
            const stats = resources();
            expect(stats.idleReadbackBytes).toBe(Math.floor(cap / size) * size);
            expect(stats.idleReadbackBuffers).toBe(Math.floor(cap / size));
        }
    } finally { buffer.dispose(); }
    await waitFrames(lifetime + 4);
    expect(resources().idleReadbackBuffers).toBe(0);
    expect(resources().idleReadbackBytes).toBe(0);
});

it("exact graphics > staging budgets trim idle buffers without losing pending reads or old snapshots", async () => {
    const buffer = createBuffer({size:256,usage}), previous = setReadbackCacheLimit(0);
    try {
        buffer.write(Uint32Array.of(777));
        const burst = () => Promise.all([buffer.read(),buffer.read(0,64),buffer.read(),buffer.read(0,64)]);
        const first = await burst();
        expect(resources().idleReadbackBuffers).toBe(0);
        expect(setReadbackCacheLimit(640)).toBe(0);
        for (const n of [-1,0.5,NaN,Infinity,2**53]) expect(()=>setReadbackCacheLimit(n)).toThrow("safe integer");
        expect(resources().readbackCacheLimitBytes).toBe(640);
        await burst(); const full = resources();
        expect([full.idleReadbackBytes,full.idleReadbackBuffers]).toEqual([640,4]);
        await burst();
        expect(resources().readbackAllocations).toBe(full.readbackAllocations);
        expect(resources().readbackReuses).toBe(full.readbackReuses+4);
        expect(setReadbackCacheLimit(320)).toBe(640);
        expect(resources().idleReadbackBytes).toBe(320);
        buffer.write(Uint32Array.of(321)); const pending = burst();
        expect(setReadbackCacheLimit(0)).toBe(320);
        expect(resources().idleReadbackBytes).toBe(0);
        for (const bytes of await pending) expect(new Uint32Array(bytes)[0]).toBe(321);
        for (const bytes of first) expect(new Uint32Array(bytes)[0]).toBe(777);
        expect(resources().idleReadbackBuffers).toBe(0);
    } finally { setReadbackCacheLimit(previous); buffer.dispose(); }
});

it("exact graphics > invalid buffer ranges fail before recording and leave later reads intact", async () => {
    const a = createBuffer({ size: 16, usage }), b = createBuffer({ size: 12, usage });
    try {
        const invalid: [() => unknown, string][] = [
            [() => a.read(12, 8), "readBuffer: offset 12 and size 8 exceed buffer capacity 16 bytes"],
            [() => a.read(0, 0), "readBuffer: size must be greater than 0"],
            [() => a.write(new Uint32Array([1]), 16), "writeBuffer: offset 16 and size 4 exceed buffer capacity 16 bytes"],
            [() => copyBuffer(a, b, 4, Number.MAX_SAFE_INTEGER), "copyBuffer src: offset 9007199254740991"],
            [() => copyBuffer(a, b, 4, 0, 12), "copyBuffer dst: offset 12 and size 4 exceed buffer capacity 12 bytes"],
        ];
        for (const [run, message] of invalid) {
            let error: { code?: string; message?: string } = {};
            try { run(); } catch (e) { error = e as Error; }
            expect(error.code).toBe("NV-GPU-0007");
            expect(error.message?.includes(message)).toBe(true);
        }
        a.write(new Uint8Array(0), a.size);
        copyBuffer(a, b, 0, a.size, b.size);
        a.write(new Uint32Array([123]), 12);
        copyBuffer(a, b, 4, 12, 8);
        expect(new Uint32Array(await b.read(8))[0]).toBe(123);
    } finally { a.dispose(); b.dispose(); }
});

const floatUsage = TextureUsage.Sampled | TextureUsage.CopyDst | TextureUsage.CopySrc;

it("exact graphics > compressed blocks and padded rows reach independent script storage with exact footprints", async () => {
    const buffer = createBuffer({size:16,usage});
    buffer.write(Uint32Array.of(1,2,3,4));
    for (const [format,block,bytes] of [["bc1unorm",4,8],["bc4unorm",4,8],["bc5unorm",4,16],["bc7srgb",4,16],["rgba8unorm",1,4]] as const) {
        const width = 12, height = 8, rows = height/block, packed = width/block*bytes;
        const texture = createTexture({width,height,format,usage:floatUsage});
        const src = Uint8Array.from({length:rows*packed},(_,i) => (i*31+7)%256);
        const before = resources();
        texture.write(src);
        const first = texture.read(), range = buffer.read(4,8);
        texture.write(new Uint8Array(src.length));
        const second = texture.read();
        texture.dispose();
        const [a,b,c] = await Promise.all([first,range,second]);
        const after = resources(), total = 2*a.rowPitch*rows + 8;
        expect(after.readbackBytes-before.readbackBytes).toBe(total);
        expect(after.directReadbackBytes-before.directReadbackBytes).toBe(total);
        expect([a.width,a.height,a.data.byteLength,c.data.byteLength]).toEqual([width,height,a.rowPitch*rows,a.rowPitch*rows]);
        expect(a.rowPitch>=packed).toBe(true);
        expect(Array.from(new Uint32Array(b))).toEqual([2,3]);
        const data = new Uint8Array(a.data);
        for (let y=0;y<rows;++y) {
            const row = data.subarray(y*a.rowPitch,(y+1)*a.rowPitch);
            expect(Array.from(row.subarray(0,packed))).toEqual(Array.from(src.subarray(y*packed,(y+1)*packed)));
            expect(row.subarray(packed).every(v => v===0)).toBe(true);
        }
        data.fill(255);
        expect(new Uint8Array(c.data).every(v => v===0)).toBe(true);
    }
    buffer.dispose();
});

it("exact graphics > float readback and baked colors preserve every binary16 value including diagnostics", async () => {
    const texture = createTexture({ width:128,height:128,format:"rgba16float",usage:floatUsage });
    const words = Uint16Array.from({length:65536}, (_,i) => i);
    const storage = new Float32Array(16*16384+4), vertices = storage.subarray(4);
    const vertexWords = new Uint16Array(storage.buffer,vertices.byteOffset);
    for (let i=0;i<words.length;i++) vertexWords[(i >>> 2)*32 + 28 + i%4] = i;
    const geometry = new BakedGeometry(vertices,Uint32Array.of(0,1,2),[0,0,0],[1,1,1]);
    geometry.bakedColors = true; geometry.materialize();
    const colors = geometry.attributes.color!.array;
    texture.write(words);
    const task = texture.readFloats(); texture.dispose();
    const {pixels,channels} = await task;
    expect([channels,pixels.length,colors.length]).toEqual([4,65536,65536]);
    for (const word of words) {
        const m = word % 1024, exp = (word >>> 10) & 31;
        const unsigned = exp === 31 ? (m ? NaN : Infinity) : exp ? (1+m/1024)*2**(exp-15) : m/16777216;
        const expected = word < 32768 ? unsigned : -unsigned;
        if (!Object.is(pixels[word],expected) || !Object.is(colors[word],expected))
            throw new Error(`binary16 ${word} expected ${expected}, got ${pixels[word]} and ${colors[word]}`);
    }
});

it("exact graphics > float readback removes row padding and exports explicit RGB with HDR and negative values", async () => {
    const width = 5, height = 3;
    for (const source of ["r","rg","rgba"]) for (const bits of [16,32]) {
        const format = source+bits+"float", channels = source.length;
        const texture = createTexture({width,height,format,usage:floatUsage});
        const pattern = [0,-0,-2,.5,4,65504,1/16777216], half = [0,32768,0xc000,0x3800,0x4400,0x7bff,1];
        const expected = Float32Array.from({length:width*height*channels},(_,i) => pattern[i%pattern.length]!);
        if (bits === 32) expected[1] = 123456;
        try {
            texture.write(bits === 32 ? expected : Uint16Array.from(expected,(_,i) => half[i%half.length]!));
            const first = texture.readFloats();
            if (channels === 4) {
                const rgb = await texture.readFloats("rgb");
                expect(rgb.channels).toBe(3);
                expect(rgb.pixels.every((v,i) => Object.is(v,expected[i+Math.floor(i/3)]))).toBe(true);
                const exr = encodeExrFloat(rgb), view = new DataView(exr.buffer);
                const row = 8+width*12;
                for (let y=0;y<height;y++) for (let x=0;x<width;x++) for (let c=0;c<3;c++) {
                    const offset = exr.length - (height-y)*row + 8 + 4*((2-c)*width+x);
                    expect(Object.is(view.getFloat32(offset,true),expected[(y*width+x)*4+c])).toBe(true);
                }
            }
            texture.write(new Uint8Array(expected.length*bits/8));
            const result = await first, cleared = await texture.readFloats();
            expect([result.width,result.height,result.format,result.channels,result.pixels.length]).toEqual([width,height,format,channels,expected.length]);
            expect(result.pixels.every((v,i) => Object.is(v,expected[i]))).toBe(true);
            expect(cleared.pixels.every(v => v === 0)).toBe(true);
        } finally { texture.dispose(); }
    }
    const depth = createTexture({width,height,format:"depth32float",usage:TextureUsage.DepthStencil|TextureUsage.Sampled});
    try {
        depth.clear([0,0,0,0],.375);
        const data = await depth.readFloats();
        expect(data.pixels.length).toBe(15);
        expect(data.pixels.every(v => v === .375)).toBe(true);
    } finally { depth.dispose(); }
});

it("exact graphics > float readback rejects implicit conversions and incomplete subresources", async () => {
    for (const spec of [{format:"rgba8unorm"},{format:"rg32uint"},{format:"rg16float",arrayLayers:2},
        {format:"r32float",depth:2},{format:"r32float",rgb:true}]) {
        const texture = createTexture({width:3,height:3,usage:floatUsage,format:spec.format,arrayLayers:spec.arrayLayers,depth:spec.depth});
        try {
            let error = "";
            try { await texture.readFloats(spec.rgb ? "rgb" : "all"); } catch (e) { error = String(e); }
            expect(error.includes("NV-GPU-0007")).toBe(true);
        } finally { texture.dispose(); }
    }
});
