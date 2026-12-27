import { Bloom, Mesh, SphereGeometry, MeshStandardMaterial, Renderer, Scene, createComputePipeline, TextureUsage, RenderSurface, SpatialResolve, display, viewRelative, Vector3, PerspectiveCamera, Group, WorldPages, MeshBasicMaterial, WorldPartition } from "nova";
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
        const output = view.target("test","rgba32float",8,5,TextureUsage.Storage | TextureUsage.CopySrc);
        kernel.dispatchThreads({output:output.uav},[8,1]);
        const {pixels} = await output.readFloats();
        let coverage = 0;
        for (let i=0; i<32; i+=4) {
            expect(pixels[i+64]).toBeCloseTo(pixels[i+65],5);
            expect(pixels[i+66]).toBe(1); expect(pixels[i+67]).toBe(0);
            const rate=Math.abs(i/4-3)*.1;
            const trans=Math.exp(-.2*(4+(rate?-Math.expm1(-rate*4)/rate:4)));
            expect(pixels[i+96]).toBeCloseTo(.7*(1-trans),5);
            for (const offset of [97,98,99]) expect(pixels[i+offset]).toBeCloseTo(trans,5);
            expect(pixels[i+128]).toBeCloseTo(Math.exp(-1),5);
            expect(pixels[i+129]).toBe(1); expect(pixels[i+130]).toBe(1);
            expect(pixels[i+131]).toBeCloseTo(.7,5);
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


it("standalone stages > custom path > alternate depth and custom bloom levels without renderer or stale textures", async () => {
    const v = new RenderSurface(), bloom = new Bloom();
    try {
        const current=v.target("c","rgba16float",33,17), motion=v.target("motion","rg16float",33,17);
        current.clear([.5,.5,.5,1]); motion.clear();
        const resolve = () => {
            const depth = v.depthTarget(33,17); depth.clear(undefined,.25);
            v.reproject({current,depth,motion,jitter:[0,0]},33,17);
            return depth;
        };
        const a=resolve(), b=resolve();
        expect(a!==b).toBe(true); expect(resolve()===a).toBe(true);
        v.resetHistory(); resolve();
        const levels=bloom.pyramid(current);
        expect(levels.map(t=>[t.width,t.height])).toEqual([[17,9],[9,5],[5,3],[3,2],[2,1],[1,1]]);
        expect(()=>bloom.dispatch(levels[0])).toThrow("independent");
        for (const t of levels) expect((await t.readFloats()).pixels[0]).toBeCloseTo(.5,3);
        const out=bloom.dispatch(current);
        expect((await out.readFloats()).pixels[0]).toBeCloseTo(.5,3);
        expect(()=>bloom.pyramid(levels[0])).toThrow("independent");
        bloom.intensity=0;
        const small=v.target("small","rgba16float",8,8);
        expect(bloom.dispatch(small)===small).toBe(true); expect(out.disposed).toBe(true);
        const narrow=v.target("narrow","rgba16float",1,15); narrow.clear([1,1,1,1]);
        bloom.threshold=.25;
        const tiny=bloom.pyramid(narrow);
        expect(tiny.map(t=>[t.width,t.height])).toEqual([[1,8],[1,4],[1,2],[1,1],[1,1],[1,1]]);
        expect((await tiny[5].readFloats()).pixels[0]).toBeCloseTo(.75,3);
    } finally { v.dispose(); bloom.dispose(); }
});

it("standalone stages > custom path > failed cell load retries from an empty group",()=>{
    const view={x:5,z:5}; let starts=0;
    const w=new WorldPartition({cellSize:10,loadRadius:6,budgetMs:0,*load(cell){
        expect(cell.group.name).toBe("cell 0,0");
        if (++starts===1) { cell.group.name="incomplete"; yield; throw new Error("load failed"); }
    }});
    w.update(view);
    expect(()=>w.update(view)).toThrow("load failed");
    expect(w.cellCount).toBe(0); expect(w.children.length).toBe(0);
    w.update(view); expect(w.isLoaded(0,0)).toBe(true); expect(starts).toBe(2);
});

it("standalone stages > custom path > prefetch can yield and resume, invisible cells never enter visible traversal",()=>{
    const a={x:5,z:5}, b={x:25,z:5}, c={x:55,z:5};
    const events:string[]=[], visits:number[]=[];
    const w=new WorldPartition({cellSize:10,loadRadius:6,budgetMs:0,
        *load(cell){ events.push(`start${cell.x}`); if(cell.x===2) yield; events.push(`done${cell.x}`); },
        onCoverage(cell,weight){ if(cell.x===2) visits.push(weight); }});
    w.update(a,0,b); w.update(a,0,b); w.update([a,c],0,b);
    expect(w.isLoaded(5,0)).toBe(true); expect(w.isLoaded(2,0)).toBe(false);
    w.update([a,c],0,b); expect(w.isLoaded(2,0)).toBe(true);
    expect(events).toEqual(["start0","done0","start2","start5","done5","done2"]);
    const names=()=>{const n:string[]=[]; w.traverseVisible(o=>{if(o!==w)n.push(o.name);});return n;};
    expect(names()).toEqual(["cell 0,0","cell 5,0"]);
    w.update(b); expect(names()).toEqual(["cell 2,0"]);
    w.update([]); expect(visits).toEqual([0,1,0]);
    const axes={forward:new Vector3(0,0,2),right:new Vector3(3,0,.1)};
    expect(viewRelative(axes,.5,-1).toArray()).toEqual([.5,0,-1]);
    expect(()=>viewRelative({...axes,right:axes.forward},1,1)).toThrow("independent");
});

it("standalone stages > custom path > specular footprint tracks projected scale and leaves author roughness intact",async()=>{
    const r=new Renderer({width:96,height:96,present:false,upscaler:"off"});
    const scene=new Scene(),camera=new PerspectiveCamera(60,1,.1,50);
    const m=new MeshStandardMaterial({roughness:.035}), sphere=new Mesh(new SphereGeometry(1,64,32),m);
    r.debugView="roughness"; r.mode="raster"; r.autoExposure=false; scene.add(sphere);
    async function sample(z:number,filter:boolean){
        m.specularAA=filter; m.needsUpdate=true; camera.position.z=z; r.render(scene,camera);
        return (await r.sceneColor.readFloats("rgb")).pixels[3*(48*96+48)];
    }
    try {
        const raw=await sample(8,false), near=await sample(2,true),far=await sample(8,true);
        console.log(JSON.stringify({specularAA:{raw,near,far}}));
        expect(raw).toBeCloseTo(.035,3); expect(far).toBeGreaterThan(near); expect(near).toBeGreaterThan(raw);
        expect(m.roughness).toBe(.035);
    } finally { r.dispose(); }
});
