import { BufferUsage, createBuffer, createComputePipeline } from "nova";
import { expect, it } from "nova/test";

for (const caustic of [false,true]) it(`exact graphics > ${caustic ? "caustic" : "radiance"} cache eviction preserves colliding light samples`, async () => {
    const usage = BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc;
    const make = (stride:number,count=16) => createBuffer({stride,size:count*stride,usage});
    const keys=make(4), data=make(16), accum=make(4,130), age=make(caustic?8:4), mask=make(4);
    const output=createBuffer({size:256,usage});
    const resolve=createComputePipeline({file:caustic?"nova/caustic_resolve.slang":"nova/rcache_resolve.slang",entry:"main"});
    const probe=createComputePipeline({file:"cache-probe.slang",entry:"main"});
    const merge=(frameCounter:number,reset=0) => resolve.dispatchThreads({keys:keys.uav,data:data.uav,accum:accum.uav,age:age.uav,
        ...(caustic ? {mask:mask.uav,maskSize:16} : {}),capacity:16,history:64,frameCounter,stale:1,reset},[16]);
    const query=async (seed:boolean) => {
        probe.dispatch({keys:keys.uav,output:output.uav,caustic:Number(caustic)+(seed?2:0),key:0,
            ...(caustic ? {flux:data.uav,mask:mask.uav} : {light:data.uav})},[1]);
        return new Uint32Array(await output.read())[0]!;
    };
    const insert=async (key:number,slot:number) => {
        probe.dispatch({keys:keys.uav,output:output.uav,caustic:Number(caustic),key},[1]);
        expect(Array.from(new Uint32Array(await output.read()))).toEqual(Array(64).fill(slot));
    };
    try {
        merge(0,1);
        const live=await query(true);
        await insert(15,15); await insert(live,0);
        const samples=new Uint32Array(130);
        samples[0]=1024; samples[3]=1; accum.write(samples);
        merge(2); // Slot 15 expires, slot 0 behind it remains live.
        if (caustic) mask.write(new Uint32Array(16).fill(3));
        expect(await query(false)).toBe(live);
        await insert(live,0);
        await insert(47,15);
        await insert(live,0);
        expect(new Float32Array(await data.read())[0]).toBeGreaterThan(0);
        for (let i=1;i<=6;i++) await insert(47+16*i,i);
        await insert(159,0xffffffff);
        merge(5); merge(6);
        await insert(159,15);
    } finally {
        for (const resource of [resolve,probe,keys,data,accum,age,mask,output]) resource.dispose();
    }
});
