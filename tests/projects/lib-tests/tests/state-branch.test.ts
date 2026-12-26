import { branchState, BufferUsage, createBuffer, createTexture, TextureUsage, captureState, random, Random, registerState, restoreState, stateHash } from "nova";
import { describe, expect, it } from "nova/test";

describe("state branch", () => {
    it("runs alternate algorithms from the same point and unwinds mutations and exceptions", () => {
        const positions = new Float32Array([1,2,3]), view = positions.subarray(1);
        let count = 0;
        const off = registerState("counter",()=>count,v=>{ count=v; });
        try {
            const start = stateHash();
            const simulate = (gain:number) => branchState(()=>{
                positions[1] += random.next()*gain;
                count++;
                return positions[1];
            },{views:[view,view]});
            const a = simulate(1), b = simulate(2);
            expect(a.result).not.toBe(b.result);
            expect(a.result).toBe(simulate(1).result);
            expect(a.after.random).toEqual(b.after.random);
            expect(a.after.states.counter).toBe(1);
            expect(a.viewBytes).toBe(8);
            expect(a.verified).toBe(null);
            for (const fail of [off,()=>registerState("counter",()=>0),captureState,()=>branchState(()=>1),()=>{throw Error("failed");}]) {
                expect(()=>branchState(()=>{ count++; random.next(); view.fill(-1); fail(); },{views:[view]})).toThrow();
                expect(stateHash()).toEqual(start);
                expect(Array.from(positions)).toEqual([1,2,3]);
            }
            expect(()=>branchState(async()=>{count++;})).toThrow("synchronous");
            expect(count).toBe(0);
        } finally { off(); }
    });
    it("verifies binary restoration after setters and reports unrecoverable read-only changes", () => {
        const values = new Uint8Array([3]);
        let flag = false;
        const a = registerState("flag",()=>flag), b = registerState("bad",()=>values[0],()=>{values[0]=0;});
        try {
            expect(()=>branchState(()=>{flag=true;},{views:[values]})).toThrow("flag");
            flag=false;
            expect(values[0]).toBe(3);
            branchState(()=>{values[0]=4;},{views:[values]});
            expect(values[0]).toBe(3);
        } finally { a(); b(); }
    });
    it("queues verified GPU restoration before later writes and protects texture table dependencies", async () => {
        const texture = (name:string)=>createTexture({name,width:7,height:3,usage:TextureUsage.Sampled|TextureUsage.Storage});
        const src=texture("original"), dst=texture("other");
        const table=createBuffer({size:4,usage:BufferUsage.Storage|BufferUsage.CopyDst});
        const invalid=createTexture({width:8,height:8,mipLevels:2});
        let called = false;
        try {
            src.write(new Uint8Array(84).fill(27));
            table.writeTextureIndices([src],"sampled");
            expect(()=>branchState(()=>{called=true;},{gpu:[table,invalid],verifyGpu:true})).toThrow("single-level");
            expect(called).toBe(false);
            const result=branchState(()=>{
                src.write(new Uint8Array(84).fill(39));
                table.writeTextureIndices([dst],"storage");
                return {pixels:src.read(),bytes:table.read()};
            },{gpu:[table,src,src],verifyGpu:true});
            expect(result.gpuResources).toBe(2);
            expect(table.sampledTextures[0]).toBe(src);
            expect(table.storageTextures.length).toBe(0);
            const original = src.read(), index = table.read();
            src.write(new Uint8Array(84).fill(9));
            const checked=await result.verified!;
            expect(checked.map(r=>r.id)).toEqual([table.id,src.id]);
            expect(new Uint32Array(await result.result.bytes)[0]).toBe(dst.uavIndex);
            expect(new Uint32Array(await index)[0]).toBe(src.srvIndex);
            for(const [i,img] of [await original,await result.result.pixels,await src.read()].entries()) {
                for(let y=0;y<3;y++) expect(new Uint8Array(img.data,y*img.rowPitch,28).every(b=>b===[27,39,9][i])).toBe(true);
            }
            expect(()=>branchState(()=>{table.write(Uint32Array.of(99)); throw Error("abort");},{gpu:[table]})).toThrow("abort");
            expect(new Uint32Array(await table.read())[0]).toBe(src.srvIndex);
            expect(()=>branchState(()=>{invalid.dispose();table.write(Uint32Array.of(99));},{gpu:[invalid,table]})).toThrow("incomplete");
            expect(new Uint32Array(await table.read())[0]).toBe(src.srvIndex);
        } finally { for(const r of [src,dst,invalid,table]) if(!r.disposed) r.dispose(); }
    });
    it("repeats two streams, detaches nested values and restores a JSON round trip", () => {
        let value = { xs: [1] };
        const stale = registerState("__proto__", () => 0);
        const off = registerState("__proto__", () => value, v => { value = v; });
        stale();
        try {
            const start = stateHash().hash;
            const point = JSON.parse(JSON.stringify(captureState()));
            const step = () => value.xs.push(random.next(), point.mathRandom ? Math.random() : 1);
            step();
            const first = value.xs;
            expect(stateHash().hash).not.toBe(start);
            expect(restoreState(point).restored).toEqual(["__proto__"]);
            expect(stateHash().hash).toBe(start);
            step();
            expect(value.xs).toEqual(first);
            expect(point.states["__proto__"].xs).toEqual([1]);
            restoreState(point);
        } finally { off(); }
    });
    it("detects divergence confined to the controlled Math.random stream", () => {
        const point = captureState();
        if (point.mathRandom === null) return;
        const first = stateHash().hash;
        Math.random();
        expect(stateHash().hash).not.toBe(first);
        restoreState(point);
        expect(stateHash().hash).toBe(first);
    });
    it("rejects incompatible snapshots before any writes", () => {
        let writes = 0, readOnly = 1;
        const a = registerState("editable", () => 1, () => { writes++; });
        const b = registerState("observed", () => readOnly);
        try {
            const point = captureState();
            expect(() => restoreState({...point, random: [0,0,0,0]})).toThrow("invalid Random");
            expect(() => restoreState({...point, states: {}})).toThrow("incompatible");
            readOnly++;
            expect(() => restoreState(point)).toThrow("read-only state changed: observed");
            b();
            expect(() => restoreState(point)).toThrow("incompatible");
            expect(writes).toBe(0);
        } finally { a(); b(); }
    });
    it("reports failed setters, divergent readback and incomplete rollback", () => {
        let x = 1, y = 2, corrupt = false;
        const a = registerState("x", () => x, v => { x = corrupt ? -1 : v; random.next(); });
        const b = registerState("y", () => y, v => { y = v; if (v === 2) throw Error("refused"); });
        try {
            const point = captureState();
            x = y = 3;
            const hash = stateHash().hash;
            expect(() => restoreState(point)).toThrow("Rollback verified");
            expect(stateHash().hash).toBe(hash);
            point.states.y = 3;
            corrupt = true;
            expect(() => restoreState(point)).toThrow("Rollback incomplete: readback differs");
        } finally { a(); b(); }
    });
    it("blocks reentry, registration changes and lossy values", () => {
        for (const get of [captureState, () => registerState("leak", () => 1), () => NaN, () => new Date(), () => ({p: new Float32Array(2)})]) {
            const off = registerState("bad", get as () => unknown);
            try { expect(captureState).toThrow("NV-CTL-0002"); } finally { off(); }
        }
    });
    it("rejects sparse, fractional, oversized and negative words without reseeding", () => {
        const r = new Random(5), before = r.state;
        for (const words of [Array(4), [1], [1,2,3.1,4], [1,2,3,-1], [2**32,0,0,1]]) {
            expect(() => r.restore(words)).toThrow("invalid Random");
            expect(r.state).toEqual(before);
        }
    });
});
