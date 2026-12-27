import { createComputePipeline, TextureUsage, RenderSurface, SpatialResolve, display, viewRelative, Vector3, PerspectiveCamera, Group, WorldPages, MeshBasicMaterial, WorldPartition } from "nova";
import { expect, it } from "nova/test";

it("standalone stages > custom path > per-view spatial, temporal, resize, fit and invalid input", async () => {
    const view = new RenderSurface();
    try {
        const a = view.target("color");
        expect(a.width).toBe(display.width); expect(a.height).toBe(display.height);
        expect(view.target("color") === a).toBe(true);
        const t = view.target("color","rgba8unorm",3,2);
        expect(a.disposed).toBe(true); t.clear([1,0,0,1]);
        const k = Math.floor(Math.min(display.width/3,display.height/2));
        expect(view.present(t,"integer").slice(2)).toEqual([3*k,2*k]);
        view.present(t,"fit");
        expect(() => view.present(view.target("tooLarge","rgba8unorm",display.width+1,1),"integer")).toThrow("integer scale");
        expect(() => view.sample([],()=>{})).toThrow("NV-RENDER-0001");
        const c = view.sample(SpatialResolve.rotated4(), (color,offset,i) => {
            if (i === 0) expect(offset).toEqual([-.03125,.1875]);
            color.clear([i,1,0,1]);
        },8,4);
        expect((await c.readFloats()).pixels[0]).toBeCloseTo(1.5,4);
        const depth = view.target("d","r32float",8,4), motion = view.target("v","rg16float",8,4);
        depth.clear([1,0,0,0]); motion.clear([0,0,0,0]);
        const input = {current:c,depth,motion,jitter:"integrated" as const};
        const first = view.reproject(input,8,4), second = view.reproject(input,8,4);
        expect(second !== first).toBe(true);
        expect((await second.readFloats()).pixels[0]).toBeCloseTo(1.5,3);
        view.resetHistory(); c.clear([0,0,0,1]);
        expect((await view.reproject(input,16,8).readFloats()).pixels[0]).toBe(0);
        expect(() => view.reproject({...input,motion:depth},8,4)).toThrow("motion");
    } finally { view.dispose(); }
});

it("standalone stages > custom path > parented turn, inverse axes and nonvertical gravity", () => {
    const parent = new Group(), camera = new PerspectiveCamera(), up = new Vector3(0,1,0);
    parent.add(camera); parent.rotation.y = Math.PI/2; camera.rotation.x = -.8;
    expect(viewRelative(camera,0,1,up).x).toBeCloseTo(-1,5);
    expect(viewRelative(camera,1,0,up).z).toBeCloseTo(-1,5);
    camera.rotation.x = Math.PI/2;
    expect(viewRelative(camera,0,-1,up).x).toBeCloseTo(1,5);
    expect(viewRelative(new Vector3(0,1,0),.5,0,new Vector3(0,0,2)).x).toBeCloseTo(.5,6);
    expect(() => viewRelative(up,0,1,up)).toThrow("heading");
});

it("standalone stages > custom path > multi-view residency is independent from transition weight", () => {
    const w = new WorldPartition({cellSize:10,loadRadius:8,unloadRadius:12,fadeWidth:4,budgetMs:100,load:()=>{}});
    const at = (x:number) => ({x,z:5});
    const weight = () => { let value = -1; w.forEachReady((c,v) => { if (!c.x && !c.z) value = v; }); return value; };
    w.update([at(5),at(5),at(205)]); expect(w.cellCount).toBe(2);
    w.update(at(11)); expect(weight()).toBeCloseTo(.5,6);
    w.update(at(14)); expect(weight()).toBe(0); expect(w.isLoaded(0,0)).toBe(true);
    w.update([at(205),at(5)]); expect(weight()).toBe(1);
    w.update([]); expect(w.cellCount).toBe(0);
    expect(() => w.update(at(NaN))).toThrow("finite");
});

it("standalone stages > custom path > prediction never replaces the view or moves its fade on reversal", () => {
    const w = new WorldPages({cellSize:10,loadRadius:9,unloadRadius:15,fadeWidth:3,budgetMs:100,
        tileQuads:1,heightAt:()=>0,terrainMaterial:new MeshBasicMaterial()});
    const here = {x:12.5,z:5};
    for (const x of [100,-100,0]) {
        w.updateAhead(here,{x,z:0},1);
        expect(w.isLoaded(0,0)).toBe(true);
        let weight = -1;
        w.forEachReady((c,v)=>{ if (!c.x && !c.z) weight = v; });
        expect(weight).toBeCloseTo(.5,6);
    }
    w.update([]);
});

it("standalone stages > custom path > late load, per-view weights and cancellation on teleport", () => {
    const w = new WorldPartition({cellSize:10,loadRadius:8,budgetMs:0,fadeInSeconds:1,*load(){yield;}});
    const a = {x:5,z:5}, b = {x:205,z:5};
    const weight = (view:typeof a) => { let value = -1; w.forEachReady((c,v)=>{ if (!c.x) value = v; },view); return value; };
    expect(()=>w.update(a)).toThrow("deltaSeconds");
    w.update(a,1); expect(weight(a)).toBe(-1);
    w.update(a,1); expect(weight(a)).toBe(0);
    w.update([a,b],.5); expect(weight(a)).toBeCloseTo(.5,6); expect(weight(b)).toBe(0);
    w.update(a,.5); expect(weight(a)).toBe(1); expect(w.cellCount).toBe(1);
    w.update(b,0); expect(weight(a)).toBe(-1); expect(w.isLoaded(20,0)).toBe(false);
    w.update([],0); expect(w.cellCount).toBe(0);
});

it("standalone stages > custom path > phase integration, filtered slopes and medium path splitting", async () => {
    const view = new RenderSurface(), kernel = createComputePipeline({file:"footprint.slang"});
    try {
        const output = view.target("test","rgba32float",8,3,TextureUsage.Storage | TextureUsage.CopySrc);
        kernel.dispatchThreads({output:output.uav},[8,1]);
        const {pixels} = await output.readFloats();
        let coverage = 0;
        for (let i=0; i<32; i+=4) {
            expect(pixels[i+64]).toBeCloseTo(pixels[i+65],5);
            expect(pixels[i+66]).toBe(1); expect(pixels[i+67]).toBe(0);
            coverage += pixels[i];
            expect(pixels[i+1]).toBeCloseTo(.25,5);
            expect(pixels[i+2]).toBeCloseTo(1-Math.exp(-1),5);
            expect(pixels[i+3]).toBeCloseTo(Math.exp(-1),5);
            expect(pixels[i+32]).toBeCloseTo(.2,5);
            expect(pixels[i+33] > .2).toBe(true);
            expect(pixels[i+34]).toBe(0); expect(pixels[i+35]).toBe(1);
        }
        expect(coverage).toBeCloseTo(2,5);
    } finally { kernel.dispose(); view.dispose(); }
});
