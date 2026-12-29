import { Decal, compressTexture, GpuSceneResources, DataTexture, PlaneGeometry, MeshPhysicalMaterial, DirectionalLight, Bloom, Mesh, SphereGeometry, MeshStandardMaterial, Renderer, Scene, createComputePipeline, TextureUsage, RenderSurface, SpatialResolve, display, viewRelative, Vector3, PerspectiveCamera, Group, WorldPages, MeshBasicMaterial, WorldPartition } from "nova";
import { expect, it, nextFrame } from "nova/test";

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

it("standalone stages > specular footprint follows normal edits and keeps shared opacity", async () => {
    const r = new Renderer({width:64,height:64,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(50,1,.1,50);
    const pixels = new Uint8Array(129*65*4);
    for (let i=0;i<pixels.length;i+=4) pixels.set([(i&4) ? 155 : 100,128,252,255],i);
    const tex = new DataTexture(pixels,129,65);
    tex.mipContent="normal";
    const m = new MeshPhysicalMaterial({roughness:.06,normalMap:tex,map:tex,alphaTest:.5});
    camera.position.z=6; scene.add(new Mesh(new PlaneGeometry(2,2),m));
    r.mode="raster"; r.debugView="roughness"; r.autoExposure=false;
    async function sample() {
        r.render(scene,camera);
        return (await r.sceneColor.readFloats("rgb")).pixels[3*(32*64+32)]!;
    }
    try {
        const broad = await sample();
        expect(broad).toBeGreaterThan(.2);
        expect(r.graphicsSnapshot()!.normalVarianceMaterials).toBe(1);
        expect(r.graphicsSnapshot()!.specularAAMaterials).toBe(1);
        const binding = () => (r.sceneSnapshot().meshes as {submitted: {materialId:number, primary:string, specularAA:boolean, normalVariance:boolean}}[])[0]!.submitted;
        expect(binding().materialId).toBe(m.id);
        expect(binding().primary).toBe("visibility");
        expect(binding().normalVariance).toBe(true);
        m.specularAA=false;
        expect(binding().specularAA).toBe(true);
        m.needsUpdate=true;
        expect(await sample()).toBeCloseTo(.06,3);
        expect(binding().specularAA).toBe(false);
        expect(binding().normalVariance).toBe(false);
        m.specularAA=true;
        m.normalScale.set(0,0); m.needsUpdate=true;
        expect(await sample()).toBeCloseTo(.06,3);
        m.normalScale.set(1,1); m.needsUpdate=true;
        expect(await sample()).toBeCloseTo(broad,3);
        for (let i=0;i<pixels.length;i+=4) pixels.set([128,128,255,255],i);
        tex.needsUpdate=true;
        expect(await sample()).toBeCloseTo(.06,3);
        tex.generateMipmaps=false; tex.needsUpdate=true;
        expect(await sample()).toBeCloseTo(.06,3);
        expect(r.graphicsSnapshot()!.normalVarianceMaterials).toBe(0);
    } finally { r.dispose(); }
});

it("standalone stages > specular footprint filters independent coat normals in visibility and forward", async () => {
    const r = new Renderer({width:65,height:65,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(50,1,.1,50);
    const pixels = new Uint8Array(128*128*4);
    for (let i=0;i<pixels.length;i+=4) pixels.set([(i&4) ? 146 : 109,128,254,0],i);
    const coat = new DataTexture(pixels,128,128);
    const m = new MeshPhysicalMaterial({roughness:.8,clearcoat:1,clearcoatRoughness:.09,clearcoatNormalMap:coat});
    camera.position.z=6; scene.add(new Mesh(new PlaneGeometry(2,2),m));
    const sun = new DirectionalLight(0xffffff,.1); sun.position.set(0,0,1); scene.add(sun);
    r.mode="raster"; r.antialiasing="none"; r.autoExposure=false;
    async function peak(aa:boolean) {
        m.specularAA=aa; m.needsUpdate=true; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.normalVarianceMaterials).toBe(aa ? 1 : 0);
        expect(r.graphicsSnapshot()!.normalDirectionBytes).toBe(aa ? 2*(128*128-1)/3 : 0);
        const row=(r.sceneSnapshot().meshes as {submitted:{primary:string, coatNormalVariance:boolean, normalVariance:boolean}}[])[0]!.submitted;
        expect(row.primary).toBe(m.transparent ? "forward" : "visibility");
        expect(row.coatNormalVariance).toBe(aa);
        expect(row.normalVariance).toBe(aa && m.normalMap === coat);
        return (await r.sceneColor.readFloats("rgb")).pixels[3*(32*65+32)]!;
    }
    try {
        for (const transparent of [false,true]) {
            m.transparent=transparent;
            const raw=await peak(false), filtered=await peak(true);
            expect(filtered).toBeGreaterThan(0); expect(raw).toBeGreaterThan(filtered*2);
            sun.position.set(.14,0,1);
            const across = await peak(true);
            sun.position.set(0,.14,1);
            expect(across).toBeGreaterThan(2 * await peak(true));
            sun.position.set(0,0,1);
        }
        m.normalMap=coat;
        await peak(true);
    } finally { r.dispose(); }
});

it("standalone stages > specular footprint rotates the direct highlight on normal edits and respects signed scale", async () => {
    const r = new Renderer({width:65,height:65,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(50,1,.1,50);
    const pixels = new Uint8Array(128*128*4), tex = new DataTexture(pixels,128,128);
    const m = new MeshPhysicalMaterial({roughness:.09,metalness:1,normalMap:tex});
    const sun = new DirectionalLight(0xffffff,.1);
    camera.position.z=6; scene.add(new Mesh(new PlaneGeometry(2,2),m)); scene.add(sun);
    r.mode="raster"; r.antialiasing="none"; r.autoExposure=false;
    async function sample(sign:number) {
        sun.position.set(.1,sign*.1,1); r.render(scene,camera);
        return (await r.sceneColor.readFloats("rgb")).pixels[3*(32*65+32)]!;
    }
    try {
        for (const transparent of [false,true]) for (const sign of [1,-1]) {
            m.transparent=transparent;
            for (let i=0;i<pixels.length;i+=4) {
                const value = (i&4) ? 13 : -13;
                pixels.set([128+value,128+sign*value,252,255],i);
            }
            tex.needsUpdate=true;
            for (const scale of [1,-1]) {
                m.normalScale.set(1,scale); m.needsUpdate=true;
                expect(await sample(sign*scale)).toBeGreaterThan(4 * await sample(-sign*scale));
            }
        }
    } finally { r.dispose(); }
});

it("standalone stages > moving glossy curvature retains energy against an integrated reference", async () => {
    const r = new Renderer({width:80,height:80,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(30,1,.01,100);
    const m = new MeshStandardMaterial({roughness:.08,metalness:1});
    const sphere = new Mesh(new SphereGeometry(1,128,64),m);
    const sun = new DirectionalLight(0xffffff,.1); sun.position.set(.2,.12,1);
    scene.add(sun); scene.add(sphere); camera.position.z=6;
    r.mode="raster"; r.antialiasing="none"; r.autoExposure=false;
    r.gi.enabled=r.ao.enabled=r.caustics.enabled=r.rayTracedReflections=r.rayTracedGi=r.ssr.enabled=false;
    async function energy(scale:number, aa:boolean) {
        const n=80*scale, sums:number[]=[];
        let peak=0;
        r.resize(n,n); m.specularAA=aa; m.needsUpdate=true;
        for(let frame=0;frame<8;++frame) {
            sphere.position.x=(frame-4)*.007; r.render(scene,camera);
            const rgb=(await r.sceneColor.readFloats("rgb")).pixels;
            let sum=0;
            for(let y=26*scale;y<54*scale;++y) for(let x=26*scale;x<54*scale;++x) {
                const v=rgb[3*(y*n+x)]!;
                sum+=v; peak=Math.max(peak,v);
            }
            sums.push(sum/(scale*scale));
        }
        return {sums,peak};
    }
    try {
        expect(m.specularAA).toBe(true);
        const filtered=await energy(1,true), raw=await energy(1,false), reference=await energy(8,false);
        const error=(s:number[])=>s.reduce((total,x,i)=>total+Math.abs(x/reference.sums[i]!-1),0)/s.length;
        expect(error(filtered.sums)).toBeLessThan(.2);
        expect(error(filtered.sums)).toBeLessThan(error(raw.sums)*.4);
        r.antialiasing=[[0,0],[0,0]];
        const repeated=await energy(1,true);
        expect(repeated.peak).toBeCloseTo(filtered.peak,2);
        r.antialiasing=SpatialResolve.rotated4();
        const spatial=await energy(1,true);
        expect(spatial.peak).toBeGreaterThan(filtered.peak*.7);
        expect(error(spatial.sums)).toBeLessThan(.25);
        // Opacity one must preserve the curved highlight, including without a tangent map.
        m.transparent=true;
        const forward=await energy(1,true);
        expect(error(forward.sums)).toBeLessThan(.25);
        expect(Math.abs(forward.peak/spatial.peak-1)).toBeLessThan(.05);
    } finally { r.dispose(); }
});

it("standalone stages > specular footprint preserves filtered highlights after BC5 compression", async () => {
    const r = new Renderer({width:64,height:64,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(50,1,.1,50);
    const pixels = new Uint8Array(128*128*4);
    for (let i=0;i<pixels.length;i+=4) pixels.set([(i&4) ? 155 : 100,128,252,255],i);
    const raw = new DataTexture(pixels,128,128);
    raw.mipContent="normal";
    const packed = compressTexture(new DataTexture(pixels.slice(),128,128),{format:"bc5"});
    expect(packed.format).toBe("bc5");
    const m = new MeshPhysicalMaterial({roughness:.06,normalMap:raw});
    camera.position.z=6; scene.add(new Mesh(new PlaneGeometry(2,2),m));
    r.mode="raster"; r.antialiasing="none"; r.debugView="roughness"; r.autoExposure=false;
    async function sample() {
        m.needsUpdate=true; r.render(scene,camera);
        return (await r.sceneColor.readFloats("rgb")).pixels[3*(32*64+32)]!;
    }
    try {
        const distant=await sample();
        m.normalMap=packed;
        const filtered=await sample();
        console.log(JSON.stringify({bc5Footprint:[distant,filtered]}));
        expect(distant).toBeGreaterThan(.2);
        expect(filtered).toBeCloseTo(distant,2);
        expect(r.graphicsSnapshot()!.normalVarianceMaterials).toBe(1);
        expect(r.graphicsSnapshot()!.normalDirectionBytes).toBe(4*(128*128-1)/3);
        m.clearcoatNormalMap=packed; m.clearcoat=1;
        await sample();
        expect(r.graphicsSnapshot()!.normalDirectionBytes).toBe(4*(128*128-1)/3);
        m.specularAA=false; expect(await sample()).toBeCloseTo(.06,3);
        expect(r.graphicsSnapshot()!.normalDirectionBytes).toBe(0);
        m.specularAA=true; camera.position.z=.25;
        expect(await sample()).toBeCloseTo(.06,3);
        m.specularAA=true; camera.position.z=.25;
        expect(await sample()).toBeCloseTo(.06,3);
        camera.position.z=6; r.debugView="";
        const sun = new DirectionalLight(0xffffff,.1); scene.add(sun);
        m.metalness=1; m.clearcoatRoughness=.06;
        for (const transparent of [false,true]) for (const coat of [false,true]) {
            m.transparent=transparent; m.clearcoat=coat ? 1 : 0;
            m.normalMap=coat ? null : packed; m.clearcoatNormalMap=coat ? packed : null;
            if (coat) { m.metalness=0; m.roughness=.8; } else { m.metalness=1; m.roughness=.06; }
            sun.position.set(0,0,1);
            m.specularAA=false; const peak=await sample();
            m.specularAA=true; const filteredPeak=await sample();
            sun.position.set(.14,0,1); const along=await sample();
            sun.position.set(0,.14,1); const across=await sample();
            console.log(JSON.stringify({bc5Light:[transparent,coat,peak,filteredPeak,along,across]}));
            expect(filteredPeak).toBeGreaterThan(0);
            expect(peak).toBeGreaterThan(filteredPeak);
            m.normalMap=coat ? null : raw; m.clearcoatNormalMap=coat ? raw : null;
            sun.position.set(0,0,1); const reference=await sample();
            console.log(JSON.stringify({bc5Reference:reference}));
            expect(Math.abs(filteredPeak-reference)).toBeLessThan(.05*reference);
            expect(along).toBeGreaterThan(across);
        }
    } finally { r.dispose(); }
});

it("standalone stages > specular footprint shares original BC5 images and updates auxiliary mips", () => {
    const resources = new GpuSceneResources();
    const tex = compressTexture(new DataTexture(new Uint8Array(12*8*4).fill(128),12,8),{format:"bc5"});
    const material = new MeshPhysicalMaterial({normalMap:tex,clearcoatNormalMap:tex,clearcoat:1});
    try {
        const image = resources.getTexture(tex)!;
        resources.uploadMaterials([material]);
        expect(resources.getTexture(tex)===image).toBe(true);
        expect(image.disposed).toBe(false);
        expect(resources.normalDirectionBytes).toBe(4*(6*4+3*2+1));
        material.specularAA=false; resources.uploadMaterials([material]);
        expect(resources.normalDirectionBytes).toBe(0);
        expect(resources.getTexture(tex)===image).toBe(true);
        material.specularAA=true; tex.needsUpdate=true;
        resources.uploadMaterials([material]);
        expect(image.disposed).toBe(true);
        expect(resources.normalDirectionBytes).toBe(4*(6*4+3*2+1));
        tex.mipFilter="nearest"; tex.needsUpdate=true; resources.uploadMaterials([material]);
        expect(resources.normalDirectionBytes).toBe(0);
    } finally { resources.dispose(); }
});

it("standalone stages > specular footprint retires unbound images independently across scene revisits", async () => {
    const r = new Renderer({width:64,height:64,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(50,1,.1,50);
    const raw = new DataTexture(new Uint8Array(16*16*4).fill(128),16,16);
    const packed = compressTexture(raw.clone(),{format:"bc5"});
    const m = new MeshPhysicalMaterial({normalMap:packed,clearcoatNormalMap:packed,clearcoat:1,roughness:.3});
    camera.position.z=6; scene.add(new Mesh(new PlaneGeometry(2,2),m));
    r.mode="raster"; r.antialiasing="none"; r.debugView="roughness"; r.autoExposure=false;
    function render(changed=false) {
        if (changed) m.needsUpdate=true;
        r.render(scene,camera);
        return r.graphicsSnapshot()!.materialTextureCache;
    }
    try {
        const first=render(), aux=4*(64+16+4+1);
        const sample=async () => (await r.sceneColor.readFloats("rgb")).pixels[3*(32*64+32)]!;
        const before=await sample();
        expect(before).toBeGreaterThan(.2);
        expect(first.views).toBe(1); expect(first.images).toBe(2);
        expect(first.uploadedBytes).toBe(packed.data!.byteLength+aux);
        expect(render().uploadedBytes).toBe(0);
        await nextFrame();
        m.specularAA=false;
        expect(render(true).idleBytes).toBe(aux);
        await nextFrame();
        expect(render().releasedBytes).toBe(aux);
        expect(render().images).toBe(1);
        m.specularAA=true;
        expect(render(true).uploadedBytes).toBe(aux);
        m.normalMap=m.clearcoatNormalMap=null;
        expect(render(true).idleBytes).toBe(first.boundBytes);
        m.normalMap=m.clearcoatNormalMap=packed;
        expect(render(true).uploadedBytes).toBe(0);
        m.normalMap=m.clearcoatNormalMap=null;
        expect(render(true).views).toBe(2); // Both raw and filtered coat views were used this frame.
        await nextFrame();
        expect(render().releasedBytes).toBe(0);
        await nextFrame();
        expect(render().releasedBytes).toBe(first.boundBytes);
        expect(render().views).toBe(0);
        expect(render().images).toBe(0);
        m.normalMap=m.clearcoatNormalMap=packed;
        expect(render(true).uploadedBytes).toBe(first.boundBytes);
        expect(await sample()).toBeCloseTo(before,5);
        expect(first.idleBytes).toBe(0);
        const decal=new Decal({map:raw}); scene.add(decal);
        m.map=m.normalMap=raw; m.clearcoatNormalMap=null;
        render(true);
        await nextFrame(); render();
        await nextFrame(); expect(render().images).toBe(3);
        m.map=m.normalMap=null;
        await nextFrame(); render(true);
        await nextFrame(); expect(render().images).toBe(1);
        expect(render().boundBytes).toBe(4*(256+64+16+4+1));
        scene.remove(decal);
        await nextFrame(); render();
        await nextFrame(); expect(render().images).toBe(0);
        const views = [packed, packed.clone(), packed.clone(), packed.clone()];
        for (let frame=0;frame<3;++frame) {
            await nextFrame();
            for (const normal of views) {
                m.normalMap=m.clearcoatNormalMap=normal;
                const snap=render(true);
                expect(snap.releasedBytes).toBe(0);
                if (frame) expect(snap.uploadedBytes).toBe(0);
            }
        }
        expect(render().views).toBe(4);
    } finally { r.dispose(); }
});
