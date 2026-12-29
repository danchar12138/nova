import { Matrix4, BackSide, FrontSide, LightCloud, AmbientLight, Atmosphere, BakedGeometry, DeformedGeometry, SkinnedMesh, BufferGeometry, BufferAttribute, BufferUsage, Color, CoverageSamples, DataTexture, DirectionalLight, DoubleSide, HairMaterial, InstancedMesh, MeshPhysicalMaterial, SceneAccel, ScreenSpaceReflections, SkinMaterial, Mesh, MeshBasicMaterial, MeshStandardMaterial, PointLight,
    type GpuTexture, type PostContext, PostEffect, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SpatialResolve, TextureUsage,
    createBuffer, createComputePipeline, createTexture } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

function view() {
    const r = new Renderer({width:32,height:32,present:false,upscaler:"off"});
    r.mode = "raster"; r.autoExposure = r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    return r;
}

it("exact graphics > coverage groups use both IDs, nonadjacent samples and bit 31 in a project shader", async () => {
    const coverage = new CoverageSamples(), shifts = SpatialResolve.rotated4();
    const textures = shifts.map(() => createTexture({width:3,height:1,format:"rg32uint",usage:TextureUsage.CopyDst|TextureUsage.Sampled}));
    const output = createBuffer({size:120,usage:BufferUsage.Storage|BufferUsage.CopySrc});
    const shader = createComputePipeline({file:"coverage-groups.slang",entry:"main"});
    try {
        for (let i = 0; i < 4; i++) textures[i]!.write(new Uint32Array([5,7, 5,i%2, i,7]));
        const run = (count: number) => {
            const table = coverage.bind(Array.from({length:count},(_,i) => textures[i%4]!),Array.from({length:count},(_,i) => shifts[i%4]!));
            shader.dispatch({table, output:output.uav},[3]);
            return output.read();
        };
        expect(() => run(33)).toThrow("NV-RENDER-0001");
        expect(() => coverage.bind(textures.slice(1),shifts)).toThrow("NV-RENDER-0001");
        expect(() => coverage.bind(textures,[[0,0],[0,0],[0,.51],[0,0]])).toThrow("NV-RENDER-0001");
        const invalid = createTexture({width:3,height:1,format:"rgba8unorm",usage:TextureUsage.Sampled});
        try { expect(() => coverage.bind([invalid],[[0,0]])).toThrow("NV-RENDER-0001"); }
        finally { invalid.dispose(); }
        expect(() => coverage.bind([invalid],[[0,0]])).toThrow("NV-RENDER-0001");
        const first = run(4), many = run(32), single = run(1);
        coverage.dispose();
        expect(textures.every(t => !t.disposed)).toBe(true);
        const data = await first, ids = new Uint32Array(data), offsets = new Float32Array(data);
        expect(Array.from(ids.slice(0,3))).toEqual([5,7,15]);
        expect(Array.from(ids.slice(6,9))).toEqual([5,1,10]);
        expect(Array.from(offsets.slice(9,11))).toEqual([.25,.125]);
        expect([ids[5],ids[11],ids[17]]).toEqual([1,2,4]);
        expect(Array.from(ids.slice(18,20))).toEqual([8,15]);
        expect(Array.from(offsets.slice(20,22))).toEqual(shifts[3]!);
        expect(Array.from(ids.slice(22,24))).toEqual([8,10]);
        expect(Array.from(ids.slice(26,28))).toEqual([8,8]);
        const all = new Uint32Array(await many);
        expect([all[2],all[8],all[14],all[17]]).toEqual([0xffffffff,0xaaaaaaaa,0x88888888,4]);
        expect(Array.from(all.slice(18,20))).toEqual([0x80000000,0xffffffff]);
        expect(Array.from(all.slice(22,24))).toEqual([0x80000000,0xaaaaaaaa]);
        expect(new Uint32Array(await single)[14]).toBe(1);
    } finally { coverage.dispose(); shader.dispose(); output.dispose(); for (const t of textures) t.dispose(); }
});

it("exact graphics > mixed visibility formats preserve all 32 bits and use the same surface groups", async () => {
    const coverage = new CoverageSamples(), shader = createComputePipeline({file:"coverage-groups.slang",entry:"main"});
    const output = createBuffer({size:120,usage:BufferUsage.Storage|BufferUsage.CopySrc});
    const image = (format: string) => createTexture({width:3,height:1,format,usage:TextureUsage.CopyDst|TextureUsage.Sampled});
    const wide = image("rg32uint"), packed = image("r32uint");
    try {
        for (const bad of [-1, 1.5, 2**32, NaN]) {
            expect(() => CoverageSamples.packedBits(bad,0)).toThrow("NV-RENDER-0001");
            expect(() => CoverageSamples.packedBits(0,bad)).toThrow("NV-RENDER-0001");
        }
        for (const bits of [undefined,0,1.5,32,NaN])
            expect(() => coverage.bind([packed],[[0,0]],bits)).toThrow("NV-RENDER-0001");
        expect(CoverageSamples.packedBits(0,0)).toBe(1);
        expect(CoverageSamples.packedBits(0xffffffff,0)).toBeNull();
        for (const bits of [1,15,16,31]) {
            const x = 2**bits-1, y = 2**(32-bits)-1;
            expect(CoverageSamples.packedBits(x,y)).toBe(bits);
            expect(CoverageSamples.packedBits(x+1,y)).toBeNull();
            expect(CoverageSamples.packedBits(x,y+1)).toBeNull();
            wide.write(new Uint32Array([x,y, x,0, 0,y]));
            packed.write(new Uint32Array([0xffffffff, x, y << bits]));
            const table = coverage.bind([wide,packed,wide,packed],SpatialResolve.rotated4(),bits);
            shader.dispatch({table, output:output.uav},[3]);
            const ids = new Uint32Array(await output.read());
            expect([0,6,12].map(i => Array.from(ids.slice(i,i+3)))).toEqual([[x,y,15],[x,0,15],[0,y,15]]);
        }
    } finally { coverage.dispose(); shader.dispose(); output.dispose(); wide.dispose(); packed.dispose(); }
});

it("exact graphics > coverage switches losslessly across instance and triangle bit limits", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    // The visible panel follows culled slots. Its two triangles are at the end of the index buffer.
    const culled = new InstancedMesh(new PlaneGeometry(),new MeshBasicMaterial({color:0xff0000}),32767);
    culled.position.set(100,0,-16);
    const g = new PlaneGeometry(9,9), panel = new Mesh(g,new MeshBasicMaterial({color:0x00ff00}));
    panel.position.z = -16; scene.background = new Color(0); scene.add(culled,panel);
    const indices = new Uint32Array(3*131073);
    const coverage = SpatialResolve.rotated4();
    r.antialiasing = {coverage};
    let first: number[] | undefined;
    try {
        for (const [count, triangles, bits] of [[32766,131072,15],[32767,131072,0],[32767,65536,16],
            [32766,131073,0],[32766,131072,15]] as const) {
            culled.count = count;
            if (g.indexCount !== triangles*3) {
                indices.fill(0); indices.set([0,2,3,0,3,1],triangles*3-6);
                g.setIndex(indices.slice(0,triangles*3));
            }
            r.render(scene,camera);
            const snap = r.graphicsSnapshot()!;
            expect(snap.spatialVisibilityInstanceBits).toBe(bits);
            expect(snap.spatialScratchBytes).toBe(32*32*(bits ? 12 : 24));
            const hit = await r.inspectPixel(18,14);
            expect([hit.objectId,hit.triangle]).toEqual([panel.id,triangles-1]);
            const rgb = await linearSceneRgb(r);
            expect(rgb[3*(14*32+18)+1]).toBe(1);
            expect(rgb[3*(14*32+20)+1]).toBe(.5);
            if (first) expect(rgb).toEqual(first);
            else first = rgb;
        }
    } finally { r.dispose(); }
});

// Independent projection and blending oracle for the two triangles of the gradient panel.
// A partially transparent edge weights the covered samples differently after centroid shading.
function expected(x: number, y: number, perspective: boolean, lineX: number, z: number, shifts: [number,number][]) {
    const scale = perspective ? 18/16 : 1;
    const samples = shifts.map(([sx, sy]) => {
        const u = x + .5 - 16 - sx, v = y + .5 - 16 - sy;
        const line = Math.abs(u-lineX) < .275 && Math.abs(v) < 9;
        const panel = !line && Math.abs(u*scale) < 8 && Math.abs(v*scale) < 7.5;
        const veil = z < 0 && (!line || z > -16) && Math.max(Math.abs(u),Math.abs(v)) < 4.75*(perspective ? -16/z : 1);
        return { face:panel ? (u*15+v*16 < 0 ? 1 : 2) : 0, red:panel ? .625 + u*scale*.75/16 : line ? 4 : 0, veil };
    });
    let centroid = 0, full = 0;
    for (const s of samples) {
        const same = s.face ? samples.filter(t => t.face === s.face) : [s];
        const transmission = (s.veil ? .5 : 1)/samples.length;
        centroid += transmission * same.reduce((n,t) => n+t.red,0)/same.length;
        full += transmission * s.red;
    }
    return {centroid,full};
}

it("exact graphics > centroid coverage matches linear gradients and occlusion through transparent depth layers", async () => {
    const fast = view(), full = view(), scene = new Scene(); scene.background = new Color(0,0,1);
    const g = new PlaneGeometry(16,15);
    g.setAttribute("color",new BufferAttribute(new Float32Array([.25,0,0, 1,0,0, .25,0,0, 1,0,0]),3));
    const panel = new Mesh(g,new MeshBasicMaterial({vertexColors:true})); panel.position.z = -18;
    const line = new Mesh(new PlaneGeometry(.55,18),new MeshBasicMaterial({color:new Color(4,0,.5)})); line.position.z = -16;
    const veil = new Mesh(new PlaneGeometry(9.5,9.5),new MeshBasicMaterial({color:0x00ff00,transparent:true,opacity:.5}));
    scene.add(panel,line,veil);
    const cameras = [new PerspectiveCamera(90,1,.01,100),new OrthographicCamera(-16,16,16,-16,.01,100)];
    try {
        for (const selective of [false,true]) for (const camera of cameras) for (const z of [0,-17,-15,0]) {
            const shifts = SpatialResolve.rotated4();
            fast.antialiasing = {coverage:shifts,perSample:selective ? [panel.material,veil.material] : []}; full.antialiasing = shifts;
            veil.visible = z !== 0; veil.position.z = z;
            for (const x of [-.2,.25,.66]) {
                line.position.x = x; fast.render(scene,camera); full.render(scene,camera);
                const [a,b] = await Promise.all([linearSceneRgb(fast),linearSceneRgb(full)]);
                const snap = fast.graphicsSnapshot()!;
                expect(snap.spatialShading).toBe(selective ? "selective" : "centroid");
                expect(snap.spatialPerSampleBound).toEqual(selective ? [panel.material.id] : []);
                expect(snap.spatialLayers).toBe(z ? 4 : 0);
                expect(snap.spatialScratchBytes).toBe(32*32*(z ? 48 : 12));
                let maxError = 0;
                for (let y = 0; y < 32; y++) for (let col = 0; col < 32; col++) {
                    const k = (y*32 + col)*3, ref = expected(col,y,camera === cameras[0],x,z,shifts);
                    maxError = Math.max(maxError, Math.abs(a[k]!-(selective ? ref.full : ref.centroid)), Math.abs(b[k]!-ref.full),
                        Math.abs(a[k+1]!-b[k+1]!), Math.abs(a[k+2]!-b[k+2]!));
                }
                expect(maxError).toBeLessThan(.002);
                expect((await fast.inspectPixel(16,16)).objectId).toBe((await full.inspectPixel(16,16)).objectId);
            }
        }
        fast.resize(45,37); fast.antialiasing = {coverage:[[.1,.2],[.4,-.2]]}; fast.render(scene,cameras[0]!);
        expect(fast.graphicsSnapshot()?.spatialScratchBytes).toBe(45*37*4);
        fast.antialiasing = "none"; fast.render(scene,cameras[0]!);
        expect(fast.graphicsSnapshot()?.spatialScratchBytes).toBe(0);
        expect(fast.graphicsSnapshot()?.spatialShading).toBeNull();
    } finally { fast.dispose(); full.dispose(); }
});

it("exact graphics > coverage keeps sky behind moving fine geometry at every projection", async () => {
    const fast = view(), full = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const line = new Mesh(new PlaneGeometry(.55,14),new MeshBasicMaterial({color:new Color(7,.25,.125)}));
    line.position.z = -16; scene.add(line);
    const shifts = SpatialResolve.rotated4(); fast.antialiasing = {coverage:shifts}; full.antialiasing = shifts;
    try {
        for (const r of [fast,full]) { const sky = new Atmosphere(); sky.aerialPerspective = false; r.atmosphere = sky; }
        for (const x of [.2,.45,.75,16]) {
            line.position.x = x; fast.render(scene,camera); full.render(scene,camera);
            const [a,b] = await Promise.all([linearSceneRgb(fast),linearSceneRgb(full)]);
            expect(Math.max(...a.map((v,i) => Math.abs(v-b[i]!)/Math.max(1,b[i]!)))).toBeLessThan(.002);
        }
    } finally { fast.dispose(); full.dispose(); }
});

it("exact graphics > spatial haze reuses volumes across independently occluded projections and moving frames", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const back = new Mesh(new PlaneGeometry(48,48), new MeshBasicMaterial({color:new Color(1,0,.2)}));
    const edge = new Mesh(new PlaneGeometry(.24,6), new MeshBasicMaterial({color:new Color(0,1,0)}));
    const glass = new Mesh(new PlaneGeometry(9,9), new MeshBasicMaterial({color:new Color(0,0,1), transparent:true, opacity:.4}));
    back.position.z = -18; edge.position.z = -5; glass.position.z = -8; scene.add(back,edge,glass);
    const shifts = SpatialResolve.rotated4();
    const fast = view(), full = view(), singles = shifts.map(() => view()), all = [fast,full,...singles];
    try {
        for (const [index,r] of all.entries()) {
            r.antialiasing = index === 0 ? {coverage:shifts} : index === 1 ? shifts : [shifts[index-2]!];
            r.ssr.enabled = false;
            const fog = r.fog;
            fog.enabled = true; fog.rayTracedSun = false; fog.resolution = [12,12,24];
            fog.density = .08; fog.heightFalloff = .35; fog.albedo = [0,0,0];
        }
        for (const x of [0,.06,.17,-.09]) {
            edge.position.x = x; camera.position.y = x;
            for (const r of all) r.render(scene,camera);
            const images = await Promise.all(all.map(r => linearSceneRgb(r)));
            for (const [index,r] of [fast,full].entries()) {
                const reference = images.slice(2);
                const error = images[index]!.map((v,k) => Math.abs(v - reference.reduce((a,b) => a+b[k]!,0)/4));
                expect(Math.max(...error)).toBeLessThan(.002);
                expect(r.graphicsSnapshot()!.hazePasses).toBe(4);
            }
            expect(fast.graphicsSnapshot()!.spatialScratchBytes).toBe(32*32*3*16);
        }
        const calls: number[] = [], motion = new Set<GpuTexture>();
        fast.effects.add(new class extends PostEffect {
            readonly name = "prefix";
            apply(ctx: PostContext, input: GpuTexture) { calls.push(-1); motion.add(ctx.motion); return input; }
            applyAdditionalSample(ctx: PostContext, input: GpuTexture) { calls.push(ctx.sample!.index); motion.add(ctx.motion); return input; }
        },"fog");
        fast.render(scene,camera);
        expect(calls).toEqual([-1,1,2,3]); expect(motion.size).toBe(4);
        expect(fast.graphicsSnapshot()!.spatialScratchBytes).toBe(32*32*3*20);
        fast.effects.remove("prefix");
        glass.visible = false; fast.render(scene,camera);
        expect(fast.graphicsSnapshot()!.hazePasses).toBe(4);
        expect(fast.graphicsSnapshot()!.hazeInResolve).toBe(true);
        expect(fast.graphicsSnapshot()!.spatialScratchBytes).toBe(32*32*3*4);
        glass.visible = true; fast.effects.add(new class extends PostEffect {
            readonly name = "once";
            apply(_: PostContext, input: GpuTexture) { return input; }
        },"fog");
        expect(() => fast.render(scene,camera)).toThrow("applyAdditionalSample");
    } finally { for (const r of all) r.dispose(); }
});

it("exact graphics > spatial haze keeps thin edges stable when a distant transparent draw enters and leaves", async () => {
    const scene = new Scene(), cam = new PerspectiveCamera(90,1,.01,2000);
    const back = new Mesh(new PlaneGeometry(1400,1400),new MeshBasicMaterial({color:new Color(1,.25,.05)}));
    const line = new Mesh(new PlaneGeometry(.128,8),new MeshBasicMaterial({color:new Color(.05,1,.1)}));
    const glass = new Mesh(new PlaneGeometry(.3,.3),new MeshBasicMaterial({color:0x0000ff,transparent:true,opacity:.8}));
    back.position.z = -512; line.position.set(.0775,0,-4); glass.position.set(2.4,2.4,-3); scene.add(back,line,glass);
    const r = view(), sky = new Atmosphere(); sky.lightScene = false; sky.aerialScale = 30;
    r.ssr.enabled = false; r.atmosphere = sky;
    const fog = r.fog; fog.rayTracedSun = false; fog.resolution = [16,16,48];
    fog.density = .07; fog.albedo = [0,0,0]; fog.heightFalloff = 0;
    try {
        for (const mode of ["fog","air","both","sky","clearSky"]) {
            sky.enabled = mode !== "fog"; fog.enabled = mode !== "air"; fog.coverSky = mode !== "clearSky";
            back.visible = mode !== "sky" && mode !== "clearSky";
            let reference: number[] | undefined;
            for (const shared of [false,true]) for (let i = 0; i < 4; i++) {
                const shifts = [...SpatialResolve.rotated4()]; if (i > 1) shifts.reverse();
                r.antialiasing = shared ? {coverage:shifts} : shifts; glass.visible = i%2 === 1;
                r.render(scene,cam);
                const rgb = await linearSceneRgb(r), snap = r.graphicsSnapshot()!;
                expect(snap.hazeInResolve).toBe(shared); expect(snap.hazePasses).toBe(4);
                if (shared && !glass.visible) expect(snap.spatialScratchBytes).toBe(32*32*12);
                reference ??= rgb;
                let error = 0;
                for (let y=6;y<26;y++) for (let k=(32*y+14)*3;k<(32*y+18)*3;k++)
                    error = Math.max(error,Math.abs(rgb[k]!-reference[k]!)/Math.max(1,reference[k]!));
                if (error > .002) throw Error(`${mode} shared=${shared} step=${i} error=${error}`);
            }
        }
        fog.enabled = false;
        const aerial = r.effects.get("aerial-perspective")!;
        aerial.enabled = false; r.render(scene,cam);
        expect(r.graphicsSnapshot()!.hazePasses).toBe(0);
        aerial.enabled = true; r.render(scene,cam);
        expect(r.graphicsSnapshot()!.hazePasses).toBe(4);
        fog.enabled = true; fog.heightFalloff = -.1;
        expect(() => r.render(scene,cam)).toThrow("height fog");
        fog.heightFalloff = 0; fog.resolution = [8,8,1];
        expect(() => r.render(scene,cam)).toThrow("3D volume");
    } finally { r.dispose(); }
});

it("exact graphics > atmospheric coverage switches between direct sky and layered forward with moving HDR edges", async () => {
    const fast = view(), full = view(), scene = new Scene(), camera = new PerspectiveCamera(60, 1, .01, 1000);
    const panel = new Mesh(new PlaneGeometry(2, 6), new MeshBasicMaterial({color: new Color(6,.5,2)}));
    const front = new Mesh(new PlaneGeometry(6,4), new MeshBasicMaterial({color: new Color(.5,0,1), transparent:true, opacity:.5}));
    const behind = new Mesh(new PlaneGeometry(3,6), new MeshBasicMaterial({color: new Color(0,4,0), transparent:true, opacity:.25}));
    scene.add(panel, front, behind);
    const sky = [new Atmosphere(),new Atmosphere()];
    try {
        for (const [i,r] of [fast,full].entries()) {
            const a = sky[i]!; a.lightScene = false; a.sunAngularDiameter = .12;
            r.atmosphere = a;
        }
        const base = SpatialResolve.rotated4();
        for (const [step,n] of [4,2,4,32,32,3,1,4,4].entries()) {
            const w = step < 5 ? 32 : 37, h = step < 5 ? 32 : 29;
            fast.resize(w,h); full.resize(w,h); camera.aspect = w/h; camera.updateProjectionMatrix();
            const shifts = Array.from({length:n},(_,i) => base[i%4]!);
            fast.antialiasing = {coverage:shifts,perSample:[panel.material]}; full.antialiasing = shifts;
            const layers = step%2 === 1;
            for (const a of sky) a.aerialPerspective = step === 3 || step === 5;
            camera.position.set(.03*step, step*.23, .11);
            for (const a of sky) a.setSunElevation(4+step, -4+step);
            panel.position.set(.95, camera.position.y, -12);
            front.position.set(-.7+step*.08, camera.position.y, -10);
            behind.position.set(-1.3, camera.position.y, -13);
            front.visible = behind.visible = layers;
            fast.render(scene,camera); full.render(scene,camera);
            const snap = fast.graphicsSnapshot()!;
            expect(snap.spatialSkySamples).toBe(!layers && n>1 ? n : null);
            expect(snap.spatialIdleBytes).toBe(step === 4 || step === 8 ? w*h*(n-1)*12 : 0);
            expect(snap.spatialLayers).toBe(layers && n>1 ? n : 0);
            expect(snap.spatialScratchBytes).toBe(w*h*(n-1)*(layers ? 16 : 4));
            const [a,b] = await Promise.all([linearSceneRgb(fast),linearSceneRgb(full)]);
            const max = Math.max(...a.map((v,i) => Math.abs(v-b[i]!)/Math.max(1,b[i]!)));
            if (max > .002) throw new Error(`sky step ${step}, ${n} samples, relative error ${max}`);
            if (step === 0) expect(Math.max(...b)).toBeGreaterThan(100);
        }
        fast.render(scene,camera);
        expect(fast.graphicsSnapshot()?.spatialIdleBytes).toBe(0);
        front.visible = true; fast.render(scene,camera);
        front.visible = false; fast.render(scene,camera);
        expect(fast.graphicsSnapshot()?.spatialIdleBytes).toBe(37*29*3*12);
        fast.antialiasing = "none"; fast.render(scene,camera);
        expect(fast.graphicsSnapshot()?.spatialIdleBytes).toBe(0);
        expect(fast.graphicsSnapshot()?.spatialScratchBytes).toBe(0);
        expect(fast.graphicsSnapshot()?.spatialSkySamples).toBeNull();
    } finally { fast.dispose(); full.dispose(); }
});

it("exact graphics > mixed coverage keeps last surface motion, picking and recovery after invalid options", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const line = new Mesh(new PlaneGeometry(.4,4),new MeshBasicMaterial({color:0xff0000}));
    scene.background = new Color(0,0,1); scene.add(line);
    const tap = r.effects.add(new class extends PostEffect {
        readonly name = "coverage-motion";
        motion!: GpuTexture;
        apply(ctx: PostContext, input: GpuTexture): GpuTexture { this.motion = ctx.motion; return input; }
    }());
    try {
        const shifts: [number,number][] = [[-.25,0],[.25,0]];
        const invalid = {coverage: shifts, unexpected: true}; r.antialiasing = invalid;
        expect(() => r.render(scene,camera)).toThrow("NV-RENDER-0001");
        for (const hit of [true,false]) {
            r.antialiasing = {coverage:shifts};
            line.position.set(0,0,-16); r.render(scene,camera);
            line.position.x = .25; r.render(scene,camera);
            const [image,pixel,rgb] = await Promise.all([tap.motion.readFloats(),r.inspectPixel(16,16),linearSceneRgb(r)]);
            const k = (16*32+16)*3;
            expect(rgb.slice(k,k+3)).toEqual([.5,0,.5]);
            expect(pixel.objectId).toBe(hit ? line.id : undefined);
            const px = image.pixels[2*(16*32+16)]! * 32;
            expect(Math.abs(px - (hit ? -.25 : 0))).toBeLessThan(.00025);
            shifts.reverse();
        }
        expect(r.info.frame).toBe(4);
    } finally { r.dispose(); }
});

it("exact graphics > a moving texture edge inside one triangle distinguishes centroid and full shading", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const texture = new DataTexture(new Uint8Array([0,0,0,255, 255,255,255,255]),2,1);
    texture.minFilter = texture.magFilter = "nearest"; texture.generateMipmaps = false;
    const panel = new Mesh(new PlaneGeometry(20,20),new MeshBasicMaterial({map:texture}));
    scene.add(panel);
    const shifts = SpatialResolve.rotated4();
    try {
        for (const invalid of [null, 1, [null], [{id:panel.material.id}]]) {
            r.antialiasing = {coverage:shifts,perSample:invalid as never};
            expect(() => r.render(scene,camera)).toThrow("NV-RENDER-0001");
        }
        // The vertical texture boundary crosses the centroid but none of the four sample locations.
        for (const x of [.44,.56]) {
            panel.position.set(x,0,-16);
            for (const mode of ["centroid","selective","centroid","sample","selective"]) {
                const perSample = mode === "selective" ? [panel.material] : [];
                r.antialiasing = mode === "sample" ? shifts : {coverage:shifts,perSample}; r.render(scene,camera);
                const red = (await linearSceneRgb(r))[3*(12*32+16)];
                expect(red).toBe(mode === "centroid" ? Number(x < .5) : .5);
                const snapshot = r.graphicsSnapshot()!;
                expect(snapshot.spatialShading).toBe(mode);
                expect(snapshot.spatialScratchBytes).toBe(32*32*(mode === "sample" ? 16 : 12));
                if (mode === "selective") expect(snapshot.packedInstances).toBe(0);
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > selective texture sampling follows material identity across views, slot swaps and edits", async () => {
    const a = view(), b = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const texture = new DataTexture(new Uint8Array([0,0,0,255, 255,255,255,255]),2,1);
    texture.minFilter = texture.magFilter = "nearest"; texture.generateMipmaps = false;
    const m = new MeshBasicMaterial({map:texture}), n = new MeshBasicMaterial({map:texture}), absent = new MeshBasicMaterial();
    const left = new Mesh(new PlaneGeometry(12,16),m), right = new Mesh(left.geometry,n);
    left.position.set(-7.56,0,-16); right.position.set(8.56,0,-16); scene.add(left,right);
    const coverage = SpatialResolve.rotated4(), list = [m,m,absent];
    a.antialiasing = {coverage,perSample:list}; b.antialiasing = {coverage,perSample:[n]};
    const versions = [m.version,n.version];
    const read = async (r: Renderer) => {
        const rgb = await linearSceneRgb(r);
        return [8,24].map(x => rgb[3*(12*32+x)]);
    };
    try {
        a.render(scene,camera); b.render(scene,camera);
        const first = a.graphicsSnapshot()!;
        expect(await read(a)).toEqual([.5,0]); expect(await read(b)).toEqual([1,.5]);
        list.splice(0,list.length,n); a.render(scene,camera);
        expect(await read(a)).toEqual([1,.5]);
        expect(first.spatialPerSampleRequested).toEqual([m.id,absent.id]);
        expect(first.spatialPerSampleBound).toEqual([m.id]);
        expect(a.graphicsSnapshot()?.packedInstances).toBe(0);
        left.material = n; right.material = m; a.render(scene,camera);
        expect(await read(a)).toEqual([.5,0]);
        left.visible = false; a.render(scene,camera);
        expect(a.graphicsSnapshot()?.spatialPerSampleBound).toEqual([]);
        expect(a.graphicsSnapshot()?.spatialShading).toBe("centroid");
        left.visible = true; list.length = 0; a.render(scene,camera);
        expect(await read(a)).toEqual([1,0]);
        expect([m.version,n.version]).toEqual(versions);
    } finally { a.dispose(); b.dispose(); }
});

it("exact graphics > selective shading samples disjoint cutout islands instead of a hole at the centroid", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    scene.background = new Color(0,0,1);
    const tex = new DataTexture(new Uint8Array([255,0,0,255, 0,255,0,0, 0,255,0,0, 255,0,0,255]),4,1);
    tex.minFilter = tex.magFilter = "nearest"; tex.generateMipmaps = false; tex.repeat = [16,1];
    const panel = new Mesh(new PlaneGeometry(16,16),new MeshBasicMaterial({map:tex,alphaTest:.5}));
    panel.position.z = -16; scene.add(panel);
    const coverage = SpatialResolve.rotated4(), k = 3*(12*32+16);
    try {
        for (const offset of [0,.05,-.05]) {
            panel.position.x = offset;
            for (const mode of ["centroid","selective","sample"]) {
                r.antialiasing = mode === "sample" ? coverage : {coverage,perSample:mode === "selective" ? [panel.material] : []};
                r.render(scene,camera);
                expect((await linearSceneRgb(r)).slice(k,k+3)).toEqual(mode === "centroid" ? [0,.5,.5] : [.5,0,.5]);
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > selective specular radiance tracks full shading under a moving point light", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const panel = new Mesh(new PlaneGeometry(20,20),new MeshStandardMaterial({roughness:.14,metalness:.85}));
    const light = new PointLight(0xffffff,40,0); light.castShadow = false;
    panel.position.z = -16; scene.add(panel,light);
    const coverage = SpatialResolve.rotated4();
    const capture = async (mode: "sample" | "centroid" | "selective") => {
        r.antialiasing = mode === "sample" ? coverage : {coverage,perSample:mode === "selective" ? [panel.material] : []};
        r.render(scene,camera); return linearSceneRgb(r);
    };
    try {
        let peak = 0, sharedError = 0, selectiveError = 0;
        for (const x of [-1.21,-.67,.14,.56,1.83]) {
            light.position.set(x,1.75,-12);
            const full = await capture("sample"), shared = await capture("centroid"), selective = await capture("selective");
            for (let i=0;i<full.length;i+=3) {
                peak = Math.max(peak,full[i]!);
                sharedError = Math.max(sharedError,Math.abs(shared[i]!-full[i]!));
                selectiveError = Math.max(selectiveError,Math.abs(selective[i]!-full[i]!));
            }
        }
        expect(peak).toBeGreaterThan(1);
        expect(sharedError/peak).toBeGreaterThan(.1);
        expect(selectiveError/peak).toBeLessThan(.002);
    } finally { r.dispose(); }
});

it("exact graphics > camera features follow the first draw, reflection switches and material roles", async () => {
    const r = view(), clean = view(), scene = new Scene(), camera = new PerspectiveCamera(55,1,.01,20);
    const baseColor = new Color(.32,.21,.47), hair = new HairMaterial({baseColor});
    const skin = new SkinMaterial({baseColor,subsurfaceColor:baseColor}), plain = new MeshBasicMaterial({color:0x5588ba});
    const panel = new Mesh(new PlaneGeometry(2,2), hair), aa = {coverage:SpatialResolve.rotated4()};
    camera.position.z = 3; scene.background = new Color(.08,.04,.02); scene.add(panel);
    r.rayTracedReflections = clean.rayTracedReflections = true; r.hairTracing.skin = true;
    const draw = () => { r.render(scene,camera); return r.graphicsSnapshot()!; };
    try {
        r.antialiasing = aa;
        if (SceneAccel.supported) {
            expect(draw).toThrow("hairTracing");
            expect(r.graphicsSnapshot()).toBeNull();
        }
        r.antialiasing = "none";
        const first = draw(), traced = SceneAccel.supported;
        expect(first.tracedMaterials).toEqual(traced ? ["hair"] : []);
        expect((first.resolveDefines as string[]).includes("NOVA_HAIR_TRACE")).toBe(traced);
        expect(typeof first.resolveCreateMs).toBe("number");
        expect(Object.isFrozen(first.resolveDefines)).toBe(true);
        await linearSceneRgb(r);
        r.antialiasing = aa; r.rayTracedReflections = false;
        expect(draw().tracedMaterials).toEqual([]);
        r.rayTracedReflections = true;
        panel.rayOnly = true;
        const proxy = draw();
        expect(proxy.tracedMaterials).toEqual([]);
        expect((proxy.resolveDefines as string[]).includes("NOVA_NO_HAIR")).toBe(false);
        panel.material = skin;
        expect(draw().tracedMaterials).toEqual([]);
        panel.rayOnly = false;
        expect(draw).toThrow("subsurface");
        r.antialiasing = "none";
        expect(draw().tracedMaterials).toEqual(traced ? ["skin/eye"] : []);
        panel.material = hair;
        expect(draw().resolveCreateMs).toBeNull();
        panel.material = new HairMaterial({baseColor,transparent:true}); r.antialiasing = aa;
        expect(draw().tracedMaterials).toEqual([]);
        panel.material = plain;
        const restored = draw();
        expect(restored.tracedMaterials).toEqual([]);
        expect((restored.resolveDefines as string[]).includes("NOVA_NO_HAIR")).toBe(true);
        expect((restored.resolveDefines as string[]).includes("NOVA_TRACE_ACCUM")).toBe(false);
        clean.antialiasing = aa; clean.render(scene,camera);
        expect(restored.resolveDefines).toEqual(clean.graphicsSnapshot()?.resolveDefines);
        const [a,b] = await Promise.all([linearSceneRgb(r), linearSceneRgb(clean)]);
        expect(a).toEqual(b);
        expect(Math.max(...a)).toBeGreaterThan(.4);
    } finally { r.dispose(); clean.dispose(); }
});

it("exact graphics > mirror motion separates reflected, receiver and camera displacement", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), ortho = new OrthographicCamera(-1,1,1,-1,.01,40), eye = new PerspectiveCamera(90,1,.01,40);
    const metal = new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0});
    const mirror = new Mesh(new PlaneGeometry(12,12),metal);
    const target = new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({side:DoubleSide}));
    target.rayOnly = true; target.position.z = 2; scene.add(mirror,target);
    ortho.position.z = eye.position.z = 3;
    try {
        r.resize(65,65); r.antialiasing = "taa"; r.rayTracedReflections = true;
        r.rayTracedGi = r.rayTracedShadows = r.ssr.enabled = r.pt.accumulate = false;
        async function measure(camera: typeof ortho | typeof eye, x: number, y = 0) {
            r.render(scene,camera);
            expect(r.graphicsSnapshot()!.mirrorMotion).toBe(true);
            const {pixels} = await r.mirrorMotion!.readFloats(), k = 2*(32*65+32);
            expect(Math.abs(pixels[k]!-x)).toBeLessThan(.0005);
            expect(Math.abs(pixels[k+1]!-y)).toBeLessThan(.0005);
        }
        for (const mode of ["raster","hybrid","pt"] as const) {
            r.mode = mode; target.position.set(0,0,2); mirror.position.x = eye.position.x = 0;
            r.render(scene,ortho); target.position.set(.2,.1,2);
            await measure(ortho,-.1,.05); await measure(ortho,0);
            mirror.position.x = .2; await measure(ortho,.1);
            r.render(scene,eye); target.position.x += .2; await measure(eye,-.02);
            eye.position.x = .2; await measure(eye,.2/10-.2/6);
        }
        r.mode = "raster"; r.render(scene,eye);
        const first = r.mirrorMotion!;
        r.taaMirrorMotion = false; r.render(scene,eye);
        expect(first.disposed).toBe(true);
        expect(r.mirrorMotion).toBe(null);
        expect(r.graphicsSnapshot()!.mirrorMotionBytes).toBe(0);
        r.taaMirrorMotion = true; r.render(scene,eye);
        const guide = r.mirrorMotion!;
        expect(guide.disposed).toBe(false);
        r.resize(32,32); expect(guide.disposed).toBe(true);
        metal.roughness = .5; metal.needsUpdate = true; r.render(scene,eye);
        expect(r.mirrorMotion).toBe(null);
        metal.roughness = 0; metal.needsUpdate = true; mirror.rayOnly = true; r.render(scene,eye);
        expect(r.mirrorMotion).toBe(null);
        mirror.rayOnly = false; r.rayTracedReflections = false; r.render(scene,eye);
        expect(r.mirrorMotion).toBe(null);
    } finally { r.dispose(); }
});

it("exact graphics > mirror motion reduces moving image error without retaining a vanished strip", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,.01,40);
    camera.position.z = 3; r.resize(97,97); r.antialiasing = "taa";
    r.rayTracedGi = r.rayTracedShadows = r.ssr.enabled = false; r.rayTracedReflections = true;
    const strip = new Mesh(new PlaneGeometry(6.5/97,3),new MeshBasicMaterial({side:DoubleSide}));
    strip.rayOnly = true; strip.position.z = 2;
    scene.add(new Mesh(new PlaneGeometry(4,4),new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0})),strip);
    async function error(enabled: boolean) {
        r.taaMirrorMotion = enabled; r.resetTemporal();
        let sum = 0;
        for (let t=0; t<60; t++) {
            const center = 48.13 + .63*(Math.max(16,t)-32);
            strip.visible = t < 56; strip.position.x = 2*(center-48)/97;
            r.render(scene,camera);
            if (t < 16) continue;
            const {pixels} = await r.sceneColor.readFloats("rgb");
            let residual = 0;
            for (let i=0; i<97; i++) {
                const coverage = strip.visible ? Math.min(1,Math.max(0,2.125-Math.abs(i-center))) : 0;
                residual += Math.abs(pixels[3*(48*97+i)]!-coverage);
            }
            if (t >= 56) expect(residual).toBeLessThan(.08);
            sum += residual;
        }
        expect(r.graphicsSnapshot()!.mirrorMotionBytes).toBe(enabled ? 97*97*4 : 0);
        return sum;
    }
    try {
        const baseline = await error(false);
        expect(await error(true)).toBeLessThan(.85*baseline);
    } finally { r.dispose(); }
});

it("exact graphics > mirror motion preserves stationary receiver detail under moving radiance", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,.01,100);
    camera.position.z = 3; r.resize(97,97);
    r.rayTracedGi = r.rayTracedShadows = r.ssr.enabled = false; r.rayTracedReflections = true;
    const stripes = (width: number, period: number) => {
        const bytes = new Uint8Array(width*4);
        for (let i=0; i<width; ++i) {
            const level = Math.floor(i/period)%2 ? 250 : 55;
            bytes.set([level,level,level,255],4*i);
        }
        return new DataTexture(bytes,width,1);
    };
    const metal = new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0});
    const emitter = new MeshBasicMaterial({side:DoubleSide});
    const panel = new Mesh(new PlaneGeometry(4,4),emitter);
    panel.rayOnly = true; panel.position.z = 2;
    scene.add(new Mesh(new PlaneGeometry(2,2),metal),panel);
    const shifts = Array.from({length:16},(_,i) => [(i+.5)/16-.5,0] as const);
    async function rows(reference: boolean, speed = 1.12) {
        r.antialiasing = reference ? shifts : "taa"; r.resetTemporal();
        const samples: number[] = [];
        for (let t=reference ? 16 : 0; t<48; ++t) {
            panel.position.x = 2*(t-24)*speed/97; r.render(scene,camera);
            if (t<16) continue;
            const {pixels} = await r.sceneColor.readFloats("rgb");
            for (let i=12; i<85; ++i) samples.push(pixels[3*(48*97+i)]!);
        }
        return samples;
    }
    try {
        for (const layer of ["receiver","image","both"]) {
            metal.map = layer === "image" ? null : stripes(97,3);
            emitter.map = layer === "receiver" ? null : stripes(194,5);
            metal.needsUpdate = emitter.needsUpdate = true;
            const reference = await rows(true), actual = await rows(false);
            const errors = actual.map((v,i) => v-reference[i]!);
            expect(errors.reduce((sum,e) => sum+Math.abs(e),0)/errors.length).toBeLessThan(.075);
            let delta = 0;
            for (let i=73; i<errors.length; ++i) delta += Math.abs(errors[i]!-errors[i-73]!);
            expect(delta/(errors.length-73)).toBeLessThan(.085);
        }
        // A flat 3x3 neighborhood can still be close enough to a receiver edge
        // for the moving reflected plane to pull that edge into the next frame.
        metal.map = stripes(97,7); emitter.map = null;
        metal.needsUpdate = emitter.needsUpdate = true;
        const reference = await rows(true,2.7), actual = await rows(false,2.7);
        let error = 0, variation = 0;
        for (let i=0; i<actual.length; ++i) {
            const delta = actual[i]!-reference[i]!;
            error += Math.abs(delta);
            if (i>=73) variation += Math.abs(delta-(actual[i-73]!-reference[i-73]!));
        }
        expect(error/actual.length).toBeLessThan(.006);
        expect(variation/(actual.length-73)).toBeLessThan(.008);
    } finally { r.dispose(); }
});

for (const mode of ["raster", "hybrid"] as const)
it(`exact graphics > integrated mirror rays keep moving coverage through point TAA and respect forward occlusion (${mode})`, async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,.01,100);
    r.mode = mode; r.resize(97,97); camera.position.z = 3; r.antialiasing = "taa";
    r.rayTracedGi = r.rayTracedShadows = r.ssr.enabled = false; r.rayTracedReflections = true;
    const metal = new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0});
    const strip = new Mesh(new PlaneGeometry(1.5/97,3),new MeshBasicMaterial({side:DoubleSide}));
    const veil = new Mesh(new PlaneGeometry(3,3),new MeshBasicMaterial({color:0,transparent:true}));
    strip.rayOnly = true; strip.position.z = 2; veil.traced = false; veil.position.z = 1;
    scene.add(new Mesh(new PlaneGeometry(4,4),metal),strip,veil);
    const mask = createTexture({width:2,height:1,format:"r8unorm",usage:TextureUsage.CopyDst|TextureUsage.Sampled});
    try {
        r.reflectionSamplesByMaterial.set(metal,8);
        for (const opacity of [0,.5,1]) {
            veil.material.opacity = opacity; veil.material.needsUpdate = true; r.resetTemporal();
            let error = 0;
            for (let t=0; t<48; ++t) {
                const center = 48.13 + .63*(t-24);
                strip.position.x = 2*(center-48)/97; r.render(scene,camera);
                const {pixels} = await r.sceneColor.readFloats("rgb");
                for (let x=0; x<97; ++x) {
                    const coverage = Math.min(.75,Math.max(0,.875-Math.abs(x-center)));
                    error += Math.abs(pixels[3*(48*97+x)]! - coverage*(1-opacity));
                }
            }
            expect(error/48).toBeLessThan(opacity === 1 ? .001 : .11);
        }
        expect(r.graphicsSnapshot()!.mirrorLayerBytes).toBe(97*97*8);
        mask.write(new Uint8Array([0,128])); r.reflectionSampleMask = mask; r.render(scene,camera);
        const budget = r.graphicsSnapshot()!;
        expect(budget.reflectionSamples).toBe(1);
        expect(budget.reflectionSampleMask?.bound).toBe(true);
        expect(budget.reflectionSampleOverrides[0]!.bound).toBe(8);
        const guide = r.mirrorLayer!, {pixels} = await guide.readFloats();
        expect(pixels[4*(48*97+10)+3]).toBe(0);
        expect(pixels[4*(48*97+80)+3]).toBe(5);
        r.reflectionSamples = 8; r.reflectionSamplesByMaterial.set(metal,1); r.render(scene,camera);
        expect(guide.disposed).toBe(true); expect(r.mirrorLayer).toBe(null);
        r.reflectionSamplesByMaterial.clear(); r.render(scene,camera);
        const restored = r.mirrorLayer!;
        r.resize(48,48); expect(restored.disposed).toBe(true);
        r.render(scene,camera); expect(r.mirrorLayer!.width).toBe(48);
        r.taaMirrorMotion = false; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.mirrorLayerBytes).toBe(0);
    } finally { r.dispose(); mask.dispose(); }
});

it("exact graphics > raster reflection preserves HDR unless a scene-linear per-ray limit is requested", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(45,1,.01,40);
    try {
        expect(r.raySampleLimit).toBe(0);
        r.raySampleLimit = 12.3;
        for (const invalid of [-1,NaN,Infinity,1e-60,1e-40,1e60]) {
            expect(() => { r.raySampleLimit = invalid; }).toThrow("raySampleLimit");
            expect(r.raySampleLimit).toBe(12.3);
        }
        if (!SceneAccel.supported) return;
        r.antialiasing = "none"; r.ssr.enabled = r.rayTracedShadows = false;
        r.rayTracedReflections = true;
        // A unit-reflectance mirror looking at a uniform emitter in an otherwise dark scene.
        const mirror = new Mesh(new PlaneGeometry(8,8),new MeshStandardMaterial({color:0xffffff,metalness:1,roughness:.01}));
        const material = new MeshBasicMaterial({color:0xffffff}), source = new Mesh(new PlaneGeometry(2000,2000),material);
        source.rayOnly = true; source.rotation.y = Math.PI; source.position.z = 6;
        camera.position.z = 3; scene.background = new Color(0); scene.add(mirror,source);
        async function measure(red: number, green = red, blue = red) {
            material.color.setRGB(red,green,blue); material.needsUpdate = true;
            r.render(scene,camera);
            const rgb = await linearSceneRgb(r), snap = r.graphicsSnapshot()!, k = 3*(16*32+16);
            expect(snap.raySampleLimitRequested).toBe(r.raySampleLimit);
            expect(snap.raySampleLimit).toBe(Math.fround(r.raySampleLimit));
            const y = .2126*red + .7152*green + .0722*blue;
            const scale = r.raySampleLimit > 0 ? Math.min(1,r.raySampleLimit/y) : 1;
            for (const [c,value] of [red,green,blue].entries())
                expect(Math.abs(rgb[k+c]! / (value*scale*r.toneMappingExposure) - 1)).toBeLessThan(.002);
        }
        await measure(128,64,32);
        r.toneMappingExposure = .125; r.reflectionSamples = 4;
        await measure(128,64,32);
        await measure(1);
        r.raySampleLimit = 0; r.toneMappingExposure = 1;
        for (const value of [1,32,1024]) await measure(value);
        r.raySampleLimit = 20; r.mode = "reference";
        r.render(scene,camera);
        await linearSceneRgb(r);
        expect(r.graphicsSnapshot()!.raySampleLimit).toBe(null);
        expect(r.graphicsSnapshot()!.raySampleLimitRequested).toBe(20);
    } finally { r.dispose(); }
});

it("exact graphics > raster reflection samples reduce variance while preserving half-plane energy", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(45,1,.01,40);
    try {
        expect(r.reflectionSamples).toBe(1);
        for (const count of [0, 1.5, 65, NaN, Infinity]) {
            expect(() => { r.reflectionSamples = count; }).toThrow("reflectionSamples");
            expect(r.reflectionSamples).toBe(1);
        }
        if (!SceneAccel.supported) return;
        r.antialiasing = "none"; r.ssr.enabled = r.rayTracedShadows = false;
        r.rayTracedReflections = true;
        // Reflection of a white half-plane across a symmetric footprint. Its integrated
        // energy must be half the full-plane control, independent of the lobe width.
        const mirror = new Mesh(new PlaneGeometry(8,8),new MeshStandardMaterial({color:0xffffff,metalness:1,roughness:.44}));
        const source = new Mesh(new PlaneGeometry(2000,2000),new MeshBasicMaterial({color:0xffffff}));
        source.rayOnly = true; source.rotation.y = Math.PI; source.position.z = 6;
        camera.position.z = 3; scene.background = new Color(0); scene.add(mirror,source);
        async function measure(samples: number) {
            r.reflectionSamples = samples;
            let energy = 0, variance = 0;
            const sum = new Float64Array(32*32), square = new Float64Array(sum.length);
            for (let frame = 0; frame < 12; frame++) {
                r.render(scene,camera);
                expect(r.graphicsSnapshot()!.reflectionSamples).toBe(samples);
                const rgb = await linearSceneRgb(r);
                for (let j=0; j<sum.length; j++) {
                    const x = rgb[j*3]!;
                    sum[j] += x; square[j] += x*x;
                }
            }
            for (let j=0; j<sum.length; j++) {
                const mean = sum[j]! / 12;
                energy += mean; variance += square[j]! / 12 - mean*mean;
            }
            // Raster rays have a fixed pixel seed. Check temporal stability separately, then
            // measure spatial noise along columns parallel to the reflected edge.
            expect(variance / sum.length).toBeLessThan(1e-7);
            let spatial = 0;
            for (let x=0; x<32; x++) {
                let col = 0, colSquare = 0;
                for (let y=0; y<32; y++) {
                    const value = sum[y*32+x]! / 12;
                    col += value; colSquare += value*value;
                }
                spatial += colSquare / 32 - (col / 32)**2;
            }
            return {energy:energy / sum.length, variance:spatial / 32};
        }
        const full = await measure(8);
        source.position.x = 1000;
        const one = await measure(1), multi = await measure(8);
        expect(full.energy).toBeGreaterThan(.2);
        expect(one.variance).toBeGreaterThan(.001);
        expect(multi.variance).toBeLessThan(one.variance * .25);
        for (const trial of [one,multi]) expect(Math.abs(trial.energy / full.energy - .5)).toBeLessThan(.025);
        // Four projections used to repeat the same ray. Both variants should now approach
        // the variance of four paths at one shading point, including repeated shifts.
        const four = await measure(4), shifts = SpatialResolve.rotated4();
        for (const pattern of [shifts, shifts.map(() => [0,0] as const)]) {
            for (const aa of [pattern, {coverage:pattern, perSample:[mirror.material]}]) {
                r.antialiasing = aa;
                const spatial = await measure(1), combined = await measure(2);
                expect(spatial.variance).toBeLessThan(four.variance * 1.2);
                expect(combined.variance).toBeLessThan(multi.variance * 1.25);
                for (const trial of [spatial,combined]) expect(Math.abs(trial.energy / full.energy - .5)).toBeLessThan(.025);
            }
        }
        r.antialiasing = {coverage:shifts};
        const shared = await measure(1);
        expect(shared.variance).toBeGreaterThan(one.variance * .85);
        r.reflectionSamples = 8; r.rayTracedReflections = false; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.reflectionSamplesRequested).toBe(8);
        expect(r.graphicsSnapshot()!.reflectionSamples).toBe(null);
    } finally { r.dispose(); }
});

it("exact graphics > raster mirror rays integrate moving subpixel coverage along both axes", async () => {
    if (!SceneAccel.supported) return;
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(90,1,.01,100);
    r.resize(65,65); r.antialiasing="none"; camera.position.z=3;
    r.rayTracedGi=r.rayTracedShadows=r.ssr.enabled=false; r.rayTracedReflections=true;
    const material=new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0});
    scene.add(new Mesh(new PlaneGeometry(10,10),material));
    // Virtual distance 3 + 2 m. A reflected pixel spans 10/65 m on the emitter.
    const pixel=10/65, width=.55;
    const strip=new Mesh(new PlaneGeometry(pixel*width,16),new MeshBasicMaterial({side:DoubleSide}));
    strip.rayOnly=true; scene.add(strip);
    try {
        for (const vertical of [true,false]) {
            strip.rotation.z=vertical?0:Math.PI/2;
            for (const count of [1,3,8,16]) {
                r.reflectionSamplesByMaterial.set(material,count);
                let error=0;
                for (let frame=0;frame<16;frame++) {
                    const offset=(frame-8)*.217;
                    strip.position.set(vertical?offset*pixel:0,vertical?0:-offset*pixel,2);
                    r.render(scene,camera);
                    const {pixels}=await r.sceneColor.readFloats("rgb");
                    for (let k=-4;k<=4;k++) {
                        const expected=Math.max(0,Math.min(k+.5,offset+width/2)-Math.max(k-.5,offset-width/2));
                        const actual=pixels[3*(32*65+32+k*(vertical?1:65))]!;
                        error+=Math.abs(actual-expected);
                    }
                }
                expect(error/16).toBeLessThan(1/count+.001);
                if (count===1) expect(error/16).toBeGreaterThan(.3);
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > parallel rays preserve mirror scale and directional highlights off axis", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new OrthographicCamera(-.75,1.25,1,-1,.01,100);
    r.resize(97,97); r.antialiasing="none";
    r.rayTracedGi = r.rayTracedShadows = r.ssr.enabled = false;
    const metal = new MeshPhysicalMaterial({color:0xffffff,metalness:1,roughness:0});
    const mirror = new Mesh(new PlaneGeometry(4,4),metal);
    const panel = new Mesh(new PlaneGeometry(.5,3),new MeshBasicMaterial({side:DoubleSide}));
    panel.rayOnly=true; panel.position.x=2;
    mirror.rotation.y = panel.rotation.y = camera.rotation.y = Math.PI/2;
    scene.add(mirror,panel);
    const sun = new DirectionalLight(0xffffff,.01); sun.position.set(1,0,0);
    async function row() {
        for (let i=0;i<(r.mode==="raster"?1:5);i++) r.render(scene,camera);
        const {pixels} = await r.sceneColor.readFloats("rgb");
        return Array.from({length:97},(_,x)=>pixels[3*(48*97+x)]!);
    }
    try {
        for (const mode of ["raster","hybrid"] as const) {
            r.mode=mode; r.rayTracedReflections=true;
            for (const x of [1,9]) {
                camera.position.x=x;
                const line=await row(), width=line.filter(v=>v>.5).length;
                expect(line[36]!).toBeGreaterThan(.9);
                expect(line[55]!).toBeLessThan(.1);
                expect(width).toBe(24);
            }
        }
        r.rayTracedReflections=false; metal.roughness=.24; scene.add(sun);
        for (const transparent of [false,true]) {
            metal.transparent=transparent; metal.needsUpdate=true;
            for (const mode of ["raster","hybrid"] as const) {
                r.mode=mode;
                for (const x of [1,9]) {
                    camera.position.x=x;
                    const line=await row();
                    expect(line[36]!).toBeGreaterThan(.2);
                    expect(line[88]!).toBeCloseTo(line[36]!,2);
                }
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > deterministic mirror strips preserve motion, radiance and coat weight through reconstruction", async () => {
    if (!SceneAccel.supported) return;
    const r=view(), scene=new Scene(), camera=new OrthographicCamera(-1,1,1,-1,.01,100);
    camera.position.z=3; r.resize(97,97); r.antialiasing="none";
    r.rayTracedGi=r.rayTracedShadows=r.ssr.enabled=false; r.rayTracedReflections=true;
    const m=new MeshPhysicalMaterial({color:0xffffff,roughness:0,metalness:1});
    const strip=new Mesh(new PlaneGeometry(2/97,3),new MeshBasicMaterial({side:DoubleSide}));
    strip.rayOnly=true; strip.position.z=2;
    scene.add(new Mesh(new PlaneGeometry(4,4),m),strip);
    try {
        for (const mode of ["hybrid","pt"] as const) {
            r.mode=mode;
            for (const coat of [false,true]) {
                m.color.setRGB(coat?0:1,coat?0:1,coat?0:1); m.metalness=coat?0:1;
                m.clearcoat=coat?1:0; m.clearcoatRoughness=0; m.roughness=coat ? .8:0;
                m.specularIntensity=coat?0:1; m.needsUpdate=true;
                const expected=coat ? .04:1;
                for (const width of [1,3,7]) {
                    strip.scale.x=width;
                    for (const offset of [-8,-7,-6,8,8]) {
                        strip.position.x=2*offset/97;
                        r.render(scene,camera);
                        const {pixels}=await r.sceneColor.readFloats("rgb");
                        let error=0;
                        for (let x=0;x<97;x++) {
                            const target=Math.abs(x-48-offset)<width/2 ? expected : 0;
                            error+=Math.abs(pixels[3*(48*97+x)]!-target);
                        }
                        expect(error).toBeLessThan(.02*expected*width);
                    }
                }
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > mirror reconstruction preserves stochastic coverage across distances and reversed contrast", async () => {
    if (!SceneAccel.supported) return;
    const r=view(), scene=new Scene(), camera=new OrthographicCamera(-1,1,1,-1,.01,100);
    r.resize(97,97); camera.position.z=3; r.antialiasing="none";
    r.rayTracedGi=r.rayTracedShadows=r.ssr.enabled=false; r.rayTracedReflections=true;
    const metal=new MeshPhysicalMaterial({color:0xffffff,roughness:0,metalness:1});
    const mask=new MeshBasicMaterial({side:DoubleSide,transparent:true});
    const front=new Mesh(new PlaneGeometry(1.5,1.5),mask);
    const back=new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({side:DoubleSide}));
    front.rayOnly=back.rayOnly=true; back.position.z=30;
    scene.add(new Mesh(new PlaneGeometry(4,4),metal),front,back);
    try {
        for (const mode of ["hybrid","pt"] as const) {
            r.mode=mode;
            for (const reverse of [false,true]) {
                back.visible=reverse;
                const level=reverse?0:1;
                mask.color.setRGB(level,level,level);
                for (const opacity of [.25,.5,.75]) {
                    mask.opacity=opacity; mask.needsUpdate=true; front.position.z=reverse?5:.75;
                    let sum=0;
                    for (let frame=0;frame<8;frame++) {
                        r.render(scene,camera);
                        const {pixels}=await r.sceneColor.readFloats("rgb");
                        if (frame<4) continue;
                        for (let y=24;y<=72;y++) for (let x=24;x<=72;x++) sum+=pixels[3*(y*97+x)]!;
                    }
                    const target=reverse?1-opacity:opacity;
                    expect(Math.abs(sum/(4*49*49)-target)).toBeLessThan(.04);
                }
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > scene reflections follow independent base and coat lobes in raster, hybrid and PT", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(30,1,.01,100);
    r.resize(65,65); r.antialiasing="none";
    r.rayTracedGi = r.rayTracedShadows = r.ssr.enabled = false;
    const normal = (sign:number) => new DataTexture(new Uint8Array([128+sign*30,128,251,255]),1,1);
    const left = normal(-1), right = normal(1);
    const m = new MeshPhysicalMaterial({color:0,roughness:.93,specularIntensity:0,clearcoat:1,clearcoatRoughness:0});
    scene.add(new Mesh(new PlaneGeometry(3,3),m)); camera.position.z=3;
    for (const sign of [-1,1]) {
        const panel = new Mesh(new PlaneGeometry(6,10),new MeshBasicMaterial({color:sign===1?0xff0000:0x00ff00,side:DoubleSide}));
        panel.position.set(sign*3,0,2); panel.rayOnly=true; scene.add(panel);
    }
    async function center() {
        m.needsUpdate=true;
        const frames = r.mode === "raster" ? 1 : 10;
        let pixel = new Float32Array(3);
        for (let frame=0;frame<frames;frame++) {
            r.render(scene,camera);
            const {pixels} = await r.sceneColor.readFloats("rgb");
            pixel.set(pixels.subarray(3*(32*65+32),3*(32*65+33)));
        }
        return pixel;
    }
    try {
        for (const mode of ["raster","hybrid","pt"] as const) {
            r.mode=mode; r.rayTracedReflections=true;
            m.clearcoatNormalMap=right; m.clearcoat=1;
            const red = await center();
            // A dielectric with IOR 1.5 returns approximately 4% near normal incidence.
            expect(red[0]!).toBeCloseTo(.04,2); expect(red[1]!).toBeLessThan(.002);
            m.clearcoat=.5; m.clearcoatNormalMap=left;
            const green = await center();
            expect(green[1]!).toBeCloseTo(.02,2); expect(green[0]!).toBeLessThan(.002);
            m.clearcoat=0;
            const hit = (r.sceneSnapshot().meshes as {submitted:{coat?:{weight:number}}}[])[0]!;
            expect(hit.submitted.coat?.weight).toBe(.5);
            expect((await center())[1]!).toBeLessThan(.002);
        }
        r.mode="raster"; m.clearcoat=1; r.rayTracedReflections=false;
        expect((await center())[1]!).toBeLessThan(.002);
        r.rayTracedReflections=true; m.color.setRGB(1,1,1); m.metalness=1; m.roughness=0; m.normalMap=right;
        const split = await center();
        expect(split[0]!).toBeCloseTo(.96,2); expect(split[1]!).toBeCloseTo(.04,2);
        m.clearcoatNormalMap=null;
        const shared = await center();
        expect(shared[0]!).toBeCloseTo(1,2); expect(shared[1]!).toBeLessThan(.002);
        m.clearcoatNormalMap=left; m.clearcoatRoughness=.8;
        expect((await center())[1]!).toBeLessThan(.002);
    } finally { r.dispose(); }
});

it("exact graphics > reflection masks reject invalid views and stay owned by the project", () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera();
    const borrowed = createTexture({width:1,height:1,format:"r8unorm"});
    try {
        for (const desc of [{format:"rgba8unorm"}, {format:"r8unorm",usage:TextureUsage.CopyDst},
                            {format:"r8unorm",arrayLayers:2}, {format:"r8unorm",depth:2}]) {
            const bad = createTexture({width:2,height:2,...desc});
            try {
                r.reflectionSampleMask = bad;
                expect(() => r.render(scene,camera)).toThrow("reflectionSampleMask");
            } finally { bad.dispose(); }
        }
        const stale = createTexture({width:1,height:1,format:"r8unorm"});
        r.reflectionSampleMask = stale; stale.dispose();
        expect(() => r.render(scene,camera)).toThrow("reflectionSampleMask");
        r.reflectionSampleMask = borrowed; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.reflectionSampleMask?.bound).toBe(false);
    } finally {
        r.dispose();
        expect(borrowed.disposed).toBe(false);
        borrowed.dispose();
    }
});

it("exact graphics > per-material reflection budgets match uniform controls, switch views and undo sparse edits", async () => {
    const local = view(), low = view(), high = view(), scene = new Scene(), camera = new PerspectiveCamera(45,1,.01,40);
    const a = new MeshStandardMaterial({color:0xffffff,metalness:1,roughness:.44}), b = a.clone();
    const left = new Mesh(new PlaneGeometry(2,4),a), right = new Mesh(left.geometry,b);
    left.position.x = -1; right.position.x = 1; camera.position.z = 3;
    const source = new Mesh(new PlaneGeometry(2000,2000),new MeshBasicMaterial({color:0xffffff}));
    source.rayOnly = true; source.rotation.y = Math.PI; source.position.set(1000,0,6);
    const absent = new MeshStandardMaterial(), budgets = local.reflectionSamplesByMaterial;
    const versions = [a.version,b.version];
    scene.add(left,right,source);
    try {
        for (const key of [null,{},a.id]) {
            budgets.set(key as never, 8);
            expect(() => local.render(scene,camera)).toThrow("reflectionSamplesByMaterial");
            budgets.clear();
        }
        for (const count of [0,1.5,65,NaN,Infinity]) {
            budgets.set(absent,count);
            expect(() => local.render(scene,camera)).toThrow("reflectionSamplesByMaterial");
        }
        budgets.set(absent,2); budgets.set(source.material,3); budgets.set(a,8);
        if (!SceneAccel.supported) {
            local.render(scene,camera);
            expect(local.graphicsSnapshot()!.reflectionSampleOverrides.every(x => x.bound === null)).toBe(true);
            return;
        }
        const compare = async (count: number, leftHigh: boolean, rightHigh: boolean, spatial = false) => {
            high.reflectionSamples = count;
            for (const r of [low,high,local]) {
                r.rayTracedShadows = r.ssr.enabled = false; r.rayTracedReflections = true;
                r.antialiasing = spatial ? {coverage:SpatialResolve.rotated4(),perSample:[a,b]} : "none";
                r.render(scene,camera);
            }
            const [one,many,actual] = await Promise.all([low,high,local].map(linearSceneRgb));
            let diffLeft = 0, diffRight = 0;
            for (let j = 0; j < 1024; j++) {
                const l = j%32 < 16;
                const expected = (l ? leftHigh : rightHigh) ? many! : one!;
                if (one![3*j] !== many![3*j]) { if (l) diffLeft++; else diffRight++; }
                for (let c=0;c<3;c++) if (actual![3*j+c] !== expected[3*j+c]) throw new Error(`reflection mismatch at ${j} for ${count}`);
            }
            expect(Math.min(diffLeft,diffRight)).toBeGreaterThan(20);
            return local.graphicsSnapshot()!;
        };
        const first = await compare(8,true,false);
        budgets.set(a,64);
        expect((await compare(64,true,false)).packedInstances).toBe(0);
        budgets.delete(a); budgets.set(b,3);
        expect((await compare(3,false,true,true)).spatialPerSampleBound).toEqual([a.id,b.id]);
        left.material = b; right.material = a;
        await compare(3,true,false,true);
        local.reflectionSamples = 8; budgets.set(b,1);
        await compare(8,false,true);
        budgets.clear(); await compare(8,true,true);
        expect(first.reflectionSampleOverrides).toEqual([
            {materialId:absent.id,requested:2,bound:null}, {materialId:source.material.id,requested:3,bound:null},
            {materialId:a.id,requested:8,bound:8},
        ]);
        expect(local.graphicsSnapshot()!.reflectionSampleOverrides).toEqual([]);
        // Equal budgets on both materials. A non-divisible vertical resolution exercises screen coordinates.
        const mask = createTexture({width:2,height:3,format:"r8unorm",usage:TextureUsage.CopyDst|TextureUsage.Sampled});
        try {
            local.reflectionSampleMask = mask;
            mask.write(new Uint8Array([255,0,255,0,255,0]));
            const mapped = await compare(8,true,false);
            expect(mapped.reflectionSampleMask).toEqual({texture:String(mask.id),width:2,height:3,bound:true});
            expect(mapped.reflectionSamples).toBe(8);
            expect(mapped.packedInstances).toBe(0);
            mask.write(new Uint8Array([0,128,0,128,0,128]));
            await compare(5,false,true,true);
            budgets.set(a,3); // right-hand material, half of its two extra paths
            await compare(2,false,true);
            budgets.clear();
            local.reflectionSampleMask = null;
            expect((await compare(8,true,true)).reflectionSampleMask).toBeNull();
            local.reflectionSampleMask = mask;
            local.rayTracedReflections = false; local.render(scene,camera);
            expect(local.graphicsSnapshot()!.reflectionSampleMask?.bound).toBe(false);
        } finally { local.reflectionSampleMask = null; mask.dispose(); }
        budgets.set(b,4); local.rayTracedReflections = false; local.render(scene,camera);
        expect(local.graphicsSnapshot()!.reflectionSampleOverrides[0]!.bound).toBeNull();
        local.rayTracedReflections = true;
        left.rayOnly = true; local.render(scene,camera);
        expect(local.graphicsSnapshot()!.reflectionSampleOverrides[0]!.bound).toBeNull();
        left.rayOnly = false; local.render(scene,camera);
        expect(local.graphicsSnapshot()!.reflectionSampleOverrides[0]!.bound).toBe(4);
        expect([a.version,b.version]).toEqual(versions);
        const forward = new MeshStandardMaterial({transparent:true});
        right.material = forward; budgets.set(forward,5); local.render(scene,camera);
        expect(local.graphicsSnapshot()!.reflectionSampleOverrides[1]!.bound).toBeNull();
    } finally { local.dispose(); low.dispose(); high.dispose(); }
});

it("exact graphics > sun penumbra follows the nearest accepted caster across overlapping bounds and refits", async () => {
    if (!SceneAccel.supported) return;
    const r = new Renderer({width:64,height:64,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(8,1,.01,100);
    camera.position.z=3;
    r.mode="hybrid"; r.antialiasing="none"; r.rayTracedShadows=true;
    r.rayTracedReflections=r.rayTracedGi=r.ssr.enabled=false;
    const sun = new DirectionalLight(0xffffff,Math.PI);
    sun.angularSize=.1; sun.position.set(0,0,2); sun.castShadow=true;
    const receiver = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({roughness:1}));
    receiver.receiveShadow=true;
    const nearMaterial = new MeshBasicMaterial({side:DoubleSide, alphaTest:.5});
    const near = new Mesh(new PlaneGeometry(2,2),nearMaterial);
    // The distant sloping plane's bounds start before the receiver. Traversal can encounter it first.
    const far = new Mesh(new PlaneGeometry(24,24),new MeshBasicMaterial({side:DoubleSide}));
    near.rayOnly=near.castShadow=far.rayOnly=far.castShadow=true;
    far.position.z=3; far.rotation.y=.6;
    scene.add(receiver,sun,near,far);
    async function check(z:number) {
        near.position.z=z; r.render(scene,camera);
        const values=(await r.sunPenumbra!.readFloats()).pixels;
        const expected=.5*z*Math.tan(.05);
        expect(values.every(v=>Math.abs(v-expected)<.0002)).toBe(true);
    }
    try {
        await check(1); await check(1.5);
        scene.remove(near); scene.add(near); await check(1);
        nearMaterial.opacity=0; nearMaterial.needsUpdate=true; r.render(scene,camera);
        expect((await r.sunPenumbra!.readFloats()).pixels.every(v=>v>.065 && v<.085)).toBe(true);
        far.castShadow=false; r.render(scene,camera);
        expect((await r.sunPenumbra!.readFloats()).pixels.every(v=>v===65504)).toBe(true);
        sun.angularSize=0; r.render(scene,camera);
        expect(r.sunPenumbra).toBeNull();
    } finally { r.dispose(); }
});

it("exact graphics > spatial projections trace distinct shadow rays for the sun and local lights", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(8,1,.01,20);
    r.rayTracedReflections = r.ssr.enabled = false; r.rayTracedShadows = true;
    const surface = new MeshPhysicalMaterial({color:0xffffff,roughness:1,specularIntensity:0});
    const receiver = new Mesh(new PlaneGeometry(2,2),surface);
    receiver.receiveShadow = true;
    const blocker = new Mesh(new PlaneGeometry(4,4), new MeshBasicMaterial({side:DoubleSide}));
    blocker.castShadow = blocker.rayOnly = true; blocker.position.set(2,0,1);
    const sun = new DirectionalLight(0xffffff,Math.PI), lamp = new PointLight(0xffffff,4*Math.PI);
    sun.angularSize = .4; lamp.radius = .4;
    camera.position.z = 3; scene.add(receiver,blocker);
    // An edge through the light's center casts a symmetric penumbra. Hold projection
    // offsets fixed so only independent visibility samples can reduce its noise.
    const equal = Array.from({length:4}, () => [0,0] as const);
    async function measure() {
        let total = 0, loss = 0;
        for (let i=0;i<8;i++) {
            r.render(scene,camera);
            const rgb = await linearSceneRgb(r);
            for (let y=0;y<32;y++) for (let x=14;x<18;x++) {
                const value = rgb[3*(y*32+x)]!;
                total += value; loss += (value-.5)**2;
            }
        }
        return {mean:total/1024, loss:loss/1024};
    }
    try {
        for (const light of [sun,lamp]) {
            light.castShadow = true; light.position.z = 2; scene.add(light);
            r.antialiasing = "none";
            const one = await measure();
            expect(one.loss).toBeGreaterThan(.15);
            for (const aa of [equal,{coverage:equal,perSample:[surface]}]) {
                r.antialiasing = aa;
                const spatial = await measure();
                expect(Math.abs(spatial.mean-.5)).toBeLessThan(.06);
                expect(spatial.loss).toBeLessThan(one.loss*.4);
            }
            scene.remove(light);
        }
    } finally { r.dispose(); }
});

it("exact graphics > camera transmission switches between forward and ray hits with reflections disabled", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), camera = new PerspectiveCamera(55,1,.01,20), scene = new Scene();
    const glass = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({transmission:1,roughness:0,ior:1.01}));
    const target = new Mesh(new PlaneGeometry(6,6),new MeshBasicMaterial({color:0xff0000}));
    target.rayOnly = true; target.position.z = -1; camera.position.z = 3; scene.background = new Color(0); scene.add(glass,target);
    r.antialiasing = "none"; r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    try {
        for (const mode of ["raster","hybrid","raster"] as const) {
            r.mode = mode; r.render(scene,camera);
            const snap = r.graphicsSnapshot()!, hybrid = mode === "hybrid";
            expect(snap.rayTracedReflections).toBe(false);
            expect(snap.rayTracedTransmission).toBe(hybrid);
            expect((snap.resolveDefines as string[]).includes("NOVA_NO_RT_REFLECTIONS")).toBe(hybrid);
            if (hybrid) expect(r.accelStats.tlas).toBe("build");
            const rgb = await linearSceneRgb(r);
            const red = rgb.filter((v,i) => i%3 === 0).reduce((a,b) => a+b,0);
            if (hybrid) expect(red).toBeGreaterThan(100);
            else expect(red).toBe(0);
        }
        r.mode = "hybrid"; r.rayTracedGi = true; r.reflectionBounces = 0;
        r.render(scene,camera);
        const indirect = r.graphicsSnapshot()!.resolveDefines as string[];
        expect(indirect.includes("NOVA_NO_RT_GI")).toBe(false);
        expect(indirect.includes("NOVA_NO_CHAIN_OFF")).toBe(false);
        expect(indirect.includes("NOVA_NO_RT_REFLECTIONS")).toBe(true);
        await linearSceneRgb(r);
        r.rayTracedGi = false; glass.rayOnly = true;
        r.mode = "hybrid"; r.render(scene,camera);
        const proxy = r.graphicsSnapshot()!;
        expect(proxy.rayTracedTransmission).toBe(false);
        expect((proxy.resolveDefines as string[]).includes("NOVA_RT")).toBe(false);
        expect(Math.max(...await linearSceneRgb(r))).toBe(0);
    } finally { r.dispose(); }
});

it("exact graphics > independent screen reflections trace without color and sample current depth and exposure", async () => {
    const ssr = new ScreenSpaceReflections();
    const desc = {width:32,height:32,usage:TextureUsage.CopyDst|TextureUsage.Sampled};
    const depth = createTexture({...desc,format:"r32float"}), color = createTexture({...desc,format:"rgba16float"});
    const smaller = createTexture({...desc,width:16,format:"r32float"});
    const output = createBuffer({size:56,usage:BufferUsage.Storage|BufferUsage.CopySrc});
    const pass = createComputePipeline({file:"ssr-query.slang",entry:"main"});
    const query = async () => {
        const table = ssr.build(depth);
        expect(table.sampledTextures.includes(depth)).toBe(true);
        pass.dispatch({table,output:output.uav},[1]);
        return new Float32Array(await output.read());
    };
    try {
        depth.write(new Float32Array(1024).fill(.05));
        color.write(new Uint16Array(4096).fill(0x4000)); // all four channels = 2
        ssr.samples = 5;
        expect(() => ssr.build(depth)).toThrow("samples");
        ssr.samples = 2;
        const ray = await query();
        expect(ssr.historyBound).toBe(false);
        expect(Math.abs(ray[0]!-16)).toBeLessThan(.1);
        expect(Math.abs(ray[13]!-16)).toBeLessThan(.1);
        expect(Math.abs(ray[2]!-.05)).toBeLessThan(.00001);
        expect(ray[3]!).toBeGreaterThan(.4);
        expect(ray[7]).toBe(0);
        ssr.capture(color,{depth,exposure:4});
        expect(() => ssr.capture(color,{depth:smaller})).toThrow("NV-RENDER-0001");
        expect(() => ssr.capture(color,{shifts:[[0,.51]]})).toThrow("NV-RENDER-0001");
        expect(() => ssr.capture(color,{exposure:-1})).toThrow("NV-RENDER-0001");
        expect(() => ssr.build(color)).toThrow("NV-RENDER-0001");
        const current = await query();
        expect(ssr.historyBound).toBe(true);
        expect(current[4]).toBe(.5);
        expect(current[7]).toBeGreaterThan(.4);
        expect(current[11]).toBe(0);
        ssr.capture(color);
        const open = await query();
        expect(open[8]).toBe(2);
        ssr.reset();
        expect((await query())[7]).toBe(0);
        ssr.capture(color,{depth});
        ssr.build(smaller);
        expect(ssr.historyBound).toBe(false);
        expect((await query())[7]).toBe(0);
    } finally { ssr.dispose(); pass.dispose(); output.dispose(); color.dispose(); depth.dispose(); smaller.dispose(); }
});

it("exact graphics > screen reflections follow object and vertex motion and reject a nearby old occluder", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(60,1,.01,100);
    camera.position.set(0,1.5,4); camera.lookAt(0,1,0);
    const floor = new Mesh(new PlaneGeometry(12,12), new MeshStandardMaterial({color:0xffffff,metalness:1,roughness:0}));
    const wall = new Mesh(new PlaneGeometry(2,2), new MeshBasicMaterial({color:0xff0000}));
    const blocker = new Mesh(new PlaneGeometry(1.6,2.5),new MeshBasicMaterial({color:0x00ff00}));
    floor.rotation.x = -Math.PI/2; wall.position.set(0,1,-1); blocker.position.set(0,1,-.94);
    scene.add(floor,wall,blocker);
    const r = view(); r.resize(128,128); r.rayTracedReflections = r.rayTracedShadows = false;
    const attr = wall.geometry.attributes.position!, original = attr.array.slice();
    let deform = false;
    const draw = async (x: number, occluded=false) => {
        blocker.visible = occluded;
        wall.position.x = deform ? 0 : x;
        if (deform) {
            for (let i=0;i<attr.count;i++) attr.array[i*3] = original[i*3]! + x;
            attr.markUpdated(0,attr.count);
        }
        r.render(scene,camera);
        const rgb = await linearSceneRgb(r);
        let red = 0, green = 0, moment = 0;
        for (let j=86;j<107;j++) for (let i=0;i<128;i++) {
            const k = 3*(j*128+i);
            red += rgb[k]!; moment += rgb[k]!*i; green += rgb[k+1]!;
        }
        return {red, green, center: moment/red};
    };
    try {
        const points = SpatialResolve.rotated4();
        for (const aa of ["none",points,{coverage:points}] as const) {
            r.antialiasing = aa; r.resetTemporal();
            await draw(-1.15);
            for (const x of [1.15,.92,-1.15]) {
                const moving = await draw(x), steady = await draw(x);
                expect(steady.red).toBeGreaterThan(600);
                expect(Math.abs(moving.red/steady.red-1)).toBeLessThan(.035);
                expect(Math.abs(moving.center-steady.center)).toBeLessThan(.65);
            }
        }
        r.antialiasing = "none"; deform = true;
        await draw(-1.15); await draw(-1.15);
        const moved = await draw(1.15);
        expect(moved.red).toBeGreaterThan(700);
        expect(moved.center).toBeGreaterThan(85);
        await draw(0); await draw(0,true);
        expect((await draw(0,true)).green).toBeGreaterThan(500);
        expect((await draw(0)).green).toBeLessThan(1);
        expect((await draw(0)).red).toBeGreaterThan(700);
        deform = false; wall.rotation.y = 1.27;
        await draw(-1.15); await draw(-1.15);
        const steep = await draw(1.15), steady = await draw(1.15);
        expect(steady.red).toBeGreaterThan(45);
        expect(Math.abs(steep.red/steady.red-1)).toBeLessThan(.08);
    } finally { r.dispose(); }
});

it("exact graphics > current screen reflections show first frame, changing radiance and revealed surfaces", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(60,1,.01,100);
    camera.position.set(0,1.5,4); camera.lookAt(0,1,0);
    const floor = new Mesh(new PlaneGeometry(12,12), new MeshStandardMaterial({color:0xffffff,metalness:1,roughness:0}));
    const emitter = new MeshStandardMaterial({color:0,emissive:0xff0000,roughness:1});
    const wall = new Mesh(new PlaneGeometry(2,2),emitter);
    const blocker = new Mesh(new PlaneGeometry(1.6,2.5),new MeshBasicMaterial({color:0x00ff00}));
    floor.rotation.x = -Math.PI/2; wall.position.set(0,1,-1); blocker.position.set(0,1,0);
    scene.add(floor,wall,blocker);
    const r = view(); r.resize(128,128); r.rayTracedReflections = r.rayTracedShadows = false;
    r.ssr.source = "current";
    const draw = async (covered: boolean, channel: number, passes: number, value = 1) => {
        blocker.visible = covered;
        r.render(scene,camera);
        const shot = r.graphicsSnapshot()!;
        expect(shot.ssrRequestedSource).toBe(r.ssr.source);
        expect(shot.ssrRayBudget).toBe(shot.ssr ? r.ssr.samples : 0);
        expect(shot.ssrRoute === "screen").toBe(shot.ssr);
        expect(shot.ssrSource).toBe(passes ? "current" : null);
        expect(shot.ssrSourcePasses).toBe(passes);
        expect(shot.ssrHistoryBound).toBe(false);
        const rgb = await linearSceneRgb(r);
        for (let c=0;c<3;c++) {
            const v = rgb[3*(96*128+64)+c]!;
            if (passes && c===channel && value) expect(v/value).toBeGreaterThan(.7);
            else expect(v).toBeLessThan(.01);
        }
    };
    try {
        await draw(false,0,1);
        await draw(true,1,1);
        await draw(false,0,1);
        r.toneMappingExposure = 0; await draw(false,0,1,0);
        r.toneMappingExposure = 4; await draw(false,0,1,4);
        emitter.emissive.set(0x0000ff); emitter.needsUpdate = true;
        r.resetTemporal(); await draw(false,2,1,4);
        r.toneMappingExposure = 1;
        r.antialiasing = SpatialResolve.rotated4(); await draw(true,1,4);
        r.antialiasing = {coverage:SpatialResolve.rotated4()}; await draw(false,2,1);
        r.antialiasing = "none"; r.ssr.source = "previous";
        await draw(false,2,0);
        r.ssr.source = "current"; r.ssr.enabled = false; await draw(false,2,0);
        r.ssr.enabled = true; r.ssr.maxSteps = 7;
        expect(() => r.render(scene,camera)).toThrow("NV-RENDER-0001");
        r.ssr.maxSteps = 48; await draw(false,2,1);
        if (SceneAccel.supported) {
            r.mode = "hybrid";
            expect(() => r.render(scene,camera)).toThrow("NV-RENDER-0001");
        }
    } finally { r.dispose(); }
});

it("exact graphics > screen reflections follow fixed and automatic exposure and discard interrupted history", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(60,1,.01,100);
    camera.position.set(0,1.5,4); camera.lookAt(0,1,0);
    const floor = new Mesh(new PlaneGeometry(12,12), new MeshStandardMaterial({color:0xffffff,metalness:1,roughness:0}));
    const wall = new Mesh(new PlaneGeometry(2,2), new MeshBasicMaterial({color:0xff0000}));
    floor.rotation.x = -Math.PI/2; wall.position.set(0,1,-1); scene.add(floor,wall);
    for (const mode of ["raster","hybrid"] as const) {
        const r = view(); r.resize(128,128); r.mode = mode;
        r.antialiasing = {jitter:[0,0],temporalBlend:1};
        r.rayTracedReflections = r.rayTracedShadows = r.rayTracedGi = false;
        const draw = async (fixed: number, bound = true) => {
            r.toneMappingExposure = fixed; r.render(scene,camera);
            expect(r.graphicsSnapshot()?.ssrHistoryBound).toBe(bound);
            const rgb = await linearSceneRgb(r);
            return rgb[3*(96*128+64)]!;
        };
        try {
            expect(await draw(1,false)).toBe(0);
            for (let i=0;i<5;i++) await draw(1);
            const base = await draw(1);
            expect(base).toBeGreaterThan(.75);
            for (const fixed of [4,.25]) expect(Math.abs(await draw(fixed)/fixed-base)).toBeLessThan(.02);
            r.autoExposure = true; r.autoExposureRange = [4,4];
            expect(Math.abs(await draw(1)-base)).toBeLessThan(.02);
            expect(Math.abs(await draw(1)/4-base)).toBeLessThan(.02);
            expect(await draw(0)).toBe(0);
            r.ssr.enabled = r.autoExposure = false; expect(await draw(1,false)).toBe(0);
            r.ssr.enabled = true; expect(await draw(1,false)).toBe(0);
            expect(await draw(1)).toBeGreaterThan(.1);
            r.resetTemporal(); expect(await draw(1,false)).toBe(0);
        } finally { r.dispose(); }
    }
});

it("exact graphics > rough reflections follow a finite strip without flickering at the sky boundary", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,.01,100);
    r.mode = "hybrid"; r.antialiasing = "none"; r.resize(97,97); camera.position.z = 3;
    r.rayTracedShadows = r.rayTracedGi = r.ssr.enabled = false; r.rayTracedReflections = true;
    const roughness = .18, distance = 2, width = .21;
    const metal = new MeshPhysicalMaterial({metalness:1,roughness});
    const strip = new Mesh(new PlaneGeometry(width,32),new MeshBasicMaterial({side:DoubleSide}));
    strip.rayOnly = true; strip.position.z = distance;
    scene.add(new Mesh(new PlaneGeometry(4,4),metal),strip);
    // At normal incidence the GGX slope radius is alpha*sqrt(u/(1-u)). Reflect
    // through twice its angle and count the rays inside the finite emitter.
    const samples = 32768, hits = new Float64Array(97);
    for (let i=0; i<samples; i++) {
        const u = (i+.5)/samples, slope = roughness*roughness*Math.sqrt(u/(1-u));
        if (slope>=1) continue;
        const offset = distance*2*slope/(1-slope*slope), phi = i*Math.PI*(3-Math.sqrt(5));
        if (Math.abs(offset*Math.sin(phi))>16) continue;
        const dx = offset*Math.cos(phi);
        for (let x=20; x<77; x++) if (Math.abs(dx+2*(x-48)/97)<width/2) hits[x]! += 1/samples;
    }
    const measure = async (budget: number) => {
        r.reflectionSamples = budget; r.resetTemporal();
        let error=0, variation=0, count=0, prior: Float32Array | undefined;
        for (let t=0; t<32; t++) {
            r.render(scene,camera);
            if (t<15) continue;
            const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
            if (prior) for (let y=20; y<77; y++) for (let x=20; x<77; x++) {
                const i = 3*(97*y+x);
                error += Math.abs(rgb[i]!-hits[x]!);
                variation += Math.abs(rgb[i]!-prior[i]!);
                count++;
            }
            prior = rgb;
        }
        expect(r.graphicsSnapshot()!.reflectionSamples).toBe(budget);
        expect(r.graphicsSnapshot()!.reflectionDistanceReconstruction).toBe("nearest5x5");
        return {error:error/count,variation:variation/count};
    };
    try {
        const single = await measure(1), multi = await measure(8);
        expect(single.error).toBeLessThan(.045);
        expect(single.variation).toBeLessThan(.03);
        expect(multi.error).toBeLessThan(single.error);
        expect(multi.variation).toBeLessThan(single.variation);
        r.rayTracedReflections = false; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.reflectionDistanceReconstruction).toBe(null);
        r.rayTracedReflections = true; r.mode = "raster"; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.reflectionDistanceReconstruction).toBe(null);
    } finally { r.dispose(); }
});

it("exact graphics > denoising isolates alternating views and retains very bright diffuse and specular energy", async () => {
    const camera = new PerspectiveCamera(10,1,.01,100); camera.position.z = 2;
    const views = [0xff0000,0x00ff00].map(color => {
        const r = view(), scene = new Scene(), light = new AmbientLight(color, Math.PI);
        r.mode = "hybrid"; r.antialiasing = {jitter:[0,0],temporalBlend:1};
        r.rayTracedReflections = r.rayTracedShadows = r.rayTracedGi = r.ssr.enabled = false;
        const material = new MeshStandardMaterial({color:0xffffff,roughness:.04});
        scene.add(new Mesh(new PlaneGeometry(4,4),material),light);
        return {r,scene,material,light};
    });
    const draw = async (i: number, power = 1) => {
        const {r,scene,light} = views[i]!;
        light.intensity = Math.PI*power; r.toneMappingExposure = 1/power;
        r.render(scene,camera);
        const rgb = await linearSceneRgb(r), k = 3*(r.width+1)*r.width/2;
        expect(Math.abs(rgb[k+i]!-1)).toBeLessThan(.02);
        expect(Math.abs(rgb[k+1-i]!)).toBeLessThan(.005);
    };
    try {
        for (const i of [0,0,0,1,1,1,0,1,0,1]) await draw(i);
        for (const size of [48,32]) {
            views[0]!.r.resize(size,size);
            await draw(0); await draw(1);
        }
        for (const [i,v] of views.entries()) {
            v.material.metalness = i; v.material.needsUpdate = true; v.r.resetTemporal();
            await draw(i,1e6);
        }
    } finally { for (const v of views) v.r.dispose(); }
});

it("accumulation view > traced hair and skin retain radiance across exposure, blackouts and skipped blocks", async () => {
    if (!SceneAccel.supported) return;
    const scene = new Scene(), camera = new PerspectiveCamera(2,1,.001,10);
    camera.position.z = 1;
    const baseColor = new Color(.1,.1,.1);
    const panel = new Mesh(new PlaneGeometry(1,3),new HairMaterial({baseColor}));
    scene.add(panel);
    for (const mode of ["raster","hybrid"] as const) {
        const r = view();
        try {
            r.mode = mode;
            r.antialiasing = {jitter:[0,0],temporalBlend:1}; // isolate the material history from TAA
            r.rayTracedReflections = true;
            r.hairTracing.enabled = r.hairTracing.skin = true;
            r.radianceCache.enabled = false;
            const materials = [new HairMaterial({baseColor}), new SkinMaterial({baseColor,subsurfaceColor:baseColor})];
            for (const material of materials) for (const fraction of [1,.25]) {
                panel.material = material;
                material.emissionLuminance = 1;
                r.hairTracing.maxPixelFraction = fraction;
                r.resetTemporal();
                r.autoExposure = false;
                for (const fixed of [1,4,0,1,.25]) {
                    r.toneMappingExposure = fixed;
                    r.render(scene,camera);
                    expect(r.graphicsSnapshot()?.tracedMaterials).toEqual([material instanceof HairMaterial ? "hair" : "skin/eye"]);
                    expect(r.hairTracing.stride).toBe(1/fraction);
                    expect((await linearSceneRgb(r)).every(x => x === fixed)).toBe(true);
                }
                r.toneMappingExposure = 1;
                r.autoExposure = true; r.autoExposureRange = [4,4];
                for (const expected of [1,4]) {
                    r.render(scene,camera);
                    expect((await linearSceneRgb(r)).every(x => x === expected)).toBe(true);
                }
            }
        } finally { r.dispose(); }
    }
});

it("exact graphics > hybrid sun preserves overlapping penumbrae when the dominant edge changes", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(8,1,.01,20);
    r.mode = "hybrid"; r.resize(99,99); r.antialiasing = "none";
    r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    r.rayTracedShadows = true;
    const receiver = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({roughness:1,specularIntensity:0}));
    const caster = new MeshBasicMaterial({side:DoubleSide});
    const near = new Mesh(new PlaneGeometry(2,2),caster), far = new Mesh(new PlaneGeometry(2,2),caster);
    const sun = new DirectionalLight(0xffffff,Math.PI);
    receiver.receiveShadow = near.castShadow = far.castShadow = near.rayOnly = far.rayOnly = sun.castShadow = true;
    sun.position.z = 2; camera.position.z = 3; sun.angularSize = .1;
    far.position.set(1.04,0,3); scene.add(receiver,near,far,sun);
    // Each parallel edge clips the same solar disc. The stricter angular limit wins.
    // The circular segment approximation neglects the <0.4% projection distortion at 0.05 rad.
    const step = 6 * Math.tan(4*Math.PI/180) / 99;
    try {
        for (const offset of [0,.06]) {
            near.position.set(1+offset,0,1);
            const expected = Array.from({length:99},(_,x) => {
                const p = (x-49)*step;
                const u = Math.max(-1,Math.min(1,Math.min(offset-p,(.04-p)/3)/Math.tan(.05)));
                return (Math.acos(-u)+u*Math.sqrt(1-u*u))/Math.PI;
            });
            let error = 0, variation = 0, count = 0, previous: Float32Array | undefined;
            for (let frame=0;frame<24;frame++) {
                r.render(scene,camera);
                const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
                if (frame<11) continue;
                if (previous) for (let y=18;y<81;y++) for (let x=18;x<81;x++) {
                    const i = 3*(y*99+x);
                    error += Math.abs(rgb[i]!-expected[x]!);
                    variation += Math.abs(rgb[i]!-previous[i]!);
                    count++;
                }
                previous = rgb;
            }
            console.log(JSON.stringify({offset, error:error/count, variation:variation/count}));
            expect(error/count).toBeLessThan(.028);
            expect(variation/count).toBeLessThan(.032);
        }
    } finally { r.dispose(); }
});

it("exact graphics > hybrid sun keeps a thin moving shadow stable across a broad disc", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(8,1,.01,20);
    r.mode = "hybrid"; r.resize(99,99); r.antialiasing = "none";
    r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    r.rayTracedShadows = true;
    const receiver = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({roughness:1,specularIntensity:0}));
    const strip = new Mesh(new PlaneGeometry(.027,2),new MeshBasicMaterial({side:DoubleSide}));
    const sun = new DirectionalLight(0xffffff,Math.PI);
    receiver.receiveShadow = strip.castShadow = strip.rayOnly = sun.castShadow = true;
    sun.position.z = 2; camera.position.z = 3; sun.angularSize = .12;
    strip.position.z = 1.2; scene.add(receiver,strip,sun);
    const step = 6*Math.tan(4*Math.PI/180)/99, radius = strip.position.z*Math.tan(sun.angularSize/2);
    const segment = (distance: number) => {
        const u = Math.max(-1,Math.min(1,distance/radius));
        return (Math.acos(-u)+u*Math.sqrt(1-u*u))/Math.PI;
    };
    const previous = new Float32Array(99*99);
    let error = 0, variation = 0, count = 0;
    try {
        for (let frame=0;frame<40;frame++) {
            strip.position.x = frame<20 ? .09*Math.cos(frame*.31) : .04;
            r.render(scene,camera);
            const rgb = (await r.sceneColor.readFloats("rgb")).pixels;
            for (let x=18;x<81;x++) {
                const d = strip.position.x-(x-49)*step;
                const expected = 1-(segment(d+.0135)-segment(d-.0135));
                for (let y=18;y<81;y++) {
                    const i = y*99+x, delta = rgb[3*i]!-expected;
                    if (frame>0) {
                        error += Math.abs(delta);
                        variation += Math.abs(delta-previous[i]!);
                        count++;
                    }
                    previous[i] = delta;
                }
            }
        }
        console.log(JSON.stringify({error:error/count,variation:variation/count}));
        expect(error/count).toBeLessThan(.02);
        expect(variation/count).toBeLessThan(.016);
    } finally { r.dispose(); }
});

it("exact graphics > hybrid sun reconstructs a disc edge, releases moving blockers and resets history", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(8,1,.01,20);
    r.mode = "hybrid"; r.resize(96,96); r.antialiasing = "none";
    r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    r.rayTracedShadows = true;
    const receiver = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({color:0xffffff,roughness:1,specularIntensity:0}));
    const blocker = new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({side:DoubleSide}));
    const sun = new DirectionalLight(0xffffff,Math.PI);
    receiver.receiveShadow = blocker.castShadow = blocker.rayOnly = sun.castShadow = true;
    sun.position.z = 2; camera.position.z = 3; sun.angularSize = .2;
    blocker.position.set(2,0,1); scene.add(receiver,blocker,sun);
    try {
        // The fraction of a uniformly lit disc visible beyond a straight edge is a circular segment.
        const radius = Math.tan(sun.angularSize/2)*48/(3*Math.tan(4*Math.PI/180));
        let error = 0, bias = 0, count = 0;
        for (let frame=0;frame<20;frame++) {
            r.render(scene,camera);
            if (frame<8) continue;
            const rgb = await linearSceneRgb(r);
            for (let y=16;y<80;y++) for (let x=32;x<64;x++) {
                const u = Math.max(-1,Math.min(1,(x+.5-48)/radius));
                const expected = (Math.acos(u)-u*Math.sqrt(1-u*u))/Math.PI;
                const delta = rgb[3*(y*96+x)]! - expected;
                error += delta*delta; bias += delta; count++;
            }
        }
        expect(r.graphicsSnapshot()!.sunShadowReconstruction).toBe("sigma");
        expect(Math.abs(bias/count)).toBeLessThan(.045);
        expect(Math.sqrt(error/count)).toBeLessThan(.115);
        blocker.position.x = 4;
        r.render(scene,camera);
        expect((await linearSceneRgb(r))[3*(48*96+60)]!).toBeGreaterThan(.9);
        sun.angularSize = 0; blocker.position.x = 2;
        r.render(scene,camera);
        expect(r.graphicsSnapshot()!.sunShadowReconstruction).toBe(null);
        const hard = await linearSceneRgb(r);
        expect(hard[3*(48*96+47)]!).toBeGreaterThan(.9);
        expect(hard[3*(48*96+48)]!).toBeLessThan(.01);
        sun.angularSize = .2; r.resize(64,64); receiver.receiveShadow = false;
        r.render(scene,camera);
        expect(r.graphicsSnapshot()!.sunShadowReconstruction).toBe("sigma");
        expect((await linearSceneRgb(r))[3*(32*64+48)]!).toBeGreaterThan(.9);
    } finally { r.dispose(); }
});

it("exact graphics > ray cutouts preserve hard shadow coverage, share inputs and follow edits", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(20,1,.01,20);
    r.mode = "hybrid"; r.resize(64,64); r.antialiasing = "none";
    r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    r.rayTracedShadows = true;
    const bytes = new Uint8Array(64*64*4);
    for (let y=12;y<44;y++) for (let x=18;x<42;x++) if (x<31 || y>=29) bytes[(y*64+x)*4+3]=255;
    const map = new DataTexture(bytes,64,64);
    map.magFilter = map.minFilter = "nearest";
    const material = new MeshBasicMaterial({map, alphaTest:.5, side:DoubleSide});
    const plane = new PlaneGeometry(1,1), a = new Mesh(plane,material), b = new Mesh(plane,material);
    const sun = new DirectionalLight(0xffffff,Math.PI);
    const ground = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({color:0xffffff,roughness:1,specularIntensity:0}));
    ground.receiveShadow = sun.castShadow = a.castShadow = a.rayOnly = b.castShadow = b.rayOnly = true;
    a.position.z = b.position.z = 1; b.position.x = 3; sun.position.z = 2; camera.position.z = 3;
    sun.angularSize = 0; scene.add(a,b,sun,ground);
    const sample = async (trim: boolean) => {
        a.trimRayCutouts = b.trimRayCutouts = trim;
        r.render(scene,camera);
        return (await linearSceneRgb(r)).filter((_,i) => i%3 === 0).map(x => x>.5 ? 1 : 0);
    };
    try {
        const full = await sample(false);
        expect(full.includes(0) && full.includes(1)).toBe(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(0);
        expect(await sample(true)).toEqual(full);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(120);
        expect(r.graphicsSnapshot()!.rayCutoutUploadBytes).toBe(48);
        expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(2);
        a.position.x = .1;
        const moved = await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutUploadBytes).toBe(0);
        expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(0);
        const movedAgain = await sample(true);
        expect(movedAgain.filter((x,i)=>x!==moved[i]).length).toBe(0);
        const movedFull = await sample(false);
        expect((await sample(false)).filter((x,i)=>x!==movedFull[i]).length).toBe(0);
        expect(moved).toEqual(movedFull);
        map.offset = [1,0]; map.repeat = [-1,1]; material.needsUpdate = true;
        const mirrored = await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(120);
        expect(mirrored).toEqual(await sample(false));
        await sample(true);
        const normal = plane.attributes.normal!;
        normal.markUpdated(0);
        await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutUploadBytes).toBe(0);
        const positions = plane.attributes.position!;
        positions.array[0] = positions.array[0]! + .05;
        positions.markUpdated(0);
        const edited = await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutUploadBytes).toBe(0);
        expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(2);
        expect(r.accelStats.blasRefits).toBe(1);
        expect(r.accelStats.blasBuilds).toBe(0);
        expect(edited).toEqual(await sample(false));
        map.repeat = [2,1]; map.offset = [0,0]; material.needsUpdate = true;
        const tile = await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(0);
        expect(tile).toEqual(await sample(false));
        map.repeat = [1,1]; material.needsUpdate = true;
        await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(120);
        r.mode = "raster";
        await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(0);
        r.mode = "hybrid";
        await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(120);
        bytes.fill(255); map.needsUpdate = true;
        const solid = await sample(true);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(0);
        expect(solid).toEqual(await sample(false));
        expect(solid.filter(x=>x===0).length).toBeGreaterThan(full.filter(x=>x===0).length);
    } finally { r.dispose(); }
});

it("exact graphics > ray cutouts follow independent GPU poses and hold without rebuilding", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(20,1,.01,20);
    r.mode = "hybrid"; r.resize(64,64); r.antialiasing = "none";
    r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    r.rayTracedShadows = true;
    const bytes = new Uint8Array(64*64*4);
    for (let y=14;y<50;y++) for (let x=22;x<39;x++) bytes[(y*64+x)*4+3]=255;
    const map = new DataTexture(bytes,64,64);
    map.channel = 1;
    const material = new MeshBasicMaterial({map,alphaTest:.5,side:DoubleSide});
    const vertices = new Float32Array(64), deltas = new Float32Array(32);
    for (let i=0;i<4;i++) {
        const x=i%2, y=i>>1;
        vertices.set([x-.5,y-.5,0,0,0,1,0,0,1,0,0,1,x,y],16*i);
        deltas[8*i]=.25;
    }
    const base = new BakedGeometry(vertices,Uint32Array.of(0,1,2,1,3,2),[-.5,-.5,0],[.5,.5,0]);
    const make = (weights:number[]) => new SkinnedMesh(new DeformedGeometry(base,{weights,deltas,count:1,node:-1}),material,null,null);
    const weights = [0], a = make(weights), b = make([-1]);
    const sun = new DirectionalLight(0xffffff,Math.PI);
    const ground = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({color:0xffffff,roughness:1,specularIntensity:0}));
    ground.receiveShadow = sun.castShadow = a.castShadow = a.rayOnly = b.castShadow = b.rayOnly = true;
    a.position.z = b.position.z = 1; sun.position.z = 2; camera.position.z = 3;
    sun.angularSize = 0; scene.add(a,b,sun,ground);
    const sample = async () => {
        r.render(scene,camera);
        return (await linearSceneRgb(r)).filter((_,i) => i%3 === 0).map(x => x>.5 ? 1 : 0);
    };
    try {
        const first = await sample();
        expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(4);
        expect(r.graphicsSnapshot()!.rayCutoutBytes).toBe(240);
        expect(Object.keys(base.attributes)).toEqual([]);
        weights[0]=1;
        const moved = await sample();
        expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(2);
        expect(r.graphicsSnapshot()!.rayCutoutUploadBytes).toBe(0);
        expect(r.accelStats.blasRefits).toBe(1);
        expect(moved.filter((x,i)=>x!==first[i]).length).toBeGreaterThan(150);
        expect(await sample()).toEqual(moved);
        expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(0);
        expect(r.accelStats.blasRefits).toBe(0);
        a.trimRayCutouts = b.trimRayCutouts = false;
        expect(await sample()).toEqual(moved);
        weights[0]=0;
        expect(await sample()).toEqual(first);
    } finally { r.dispose(); a.deformedGeometry.dispose(); b.deformedGeometry.dispose(); }
});

it("exact graphics > sparse ray cutouts update distant index ranges and keep other triangles", async () => {
    if (!SceneAccel.supported) return;
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(20,1,.01,20);
    r.mode = "hybrid"; r.resize(64,64); r.antialiasing = "none";
    r.rayTracedReflections = r.rayTracedGi = r.ssr.enabled = false;
    r.rayTracedShadows = true;
    const bytes = new Uint8Array(64*64*4);
    for (let y=10;y<54;y++) for (let x=15;x<43;x++) bytes[(y*64+x)*4+3]=255;
    const map = new DataTexture(bytes,64,64), g = new BufferGeometry();
    const xyz:number[] = [], uv:number[] = [], index:number[] = [];
    for(let i=0;i<64;i++) {
        const x = i===19 ? -.25 : i===59 ? .25 : i+2;
        xyz.push(x-.2,-.3,0, x+.2,-.3,0, x-.2,.3,0, x+.2,.3,0);
        uv.push(0,0,1,0,0,1,1,1);
    }
    // First and second halves of every quad are 64 primitives apart.
    for(let i=0;i<256;i+=4) index.push(i,i+1,i+2);
    for(let i=0;i<256;i+=4) index.push(i+2,i+1,i+3);
    const pos = new BufferAttribute(Float32Array.from(xyz),3);
    g.setAttribute("position",pos).setAttribute("uv",new BufferAttribute(Float32Array.from(uv),2)).setIndex(index);
    const mask = new Mesh(g,new MeshBasicMaterial({map,alphaTest:.5,side:DoubleSide}));
    const sun = new DirectionalLight(0xffffff,Math.PI);
    const ground = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({color:0xffffff,roughness:1,specularIntensity:0}));
    ground.receiveShadow = sun.castShadow = mask.castShadow = mask.rayOnly = true;
    mask.position.z = 1; sun.position.z = 2; camera.position.z = 3;
    sun.angularSize = 0; scene.add(mask,sun,ground);
    const sample = async () => {
        r.render(scene,camera);
        return (await linearSceneRgb(r)).filter((_,i) => i%3 === 0).map(x => x>.5 ? 1 : 0);
    };
    try {
        let prev = await sample();
        for (const i of [19,59]) {
            for (let j=4*i;j<4*i+4;j++) pos.array[j*3+1]=pos.array[j*3+1]!+.13;
            pos.markUpdated(4*i,4);
            const next = await sample();
            expect(next.filter((x,j)=>x!==prev[j]).length).toBeGreaterThan(70);
            expect(r.graphicsSnapshot()!.rayCutoutUpdatedTriangles).toBe(80);
            expect(r.graphicsSnapshot()!.rayCutoutUploadBytes).toBe(0);
            expect(r.accelStats.blasRefits).toBe(1);
            prev = next;
        }
        mask.trimRayCutouts=false;
        expect(await sample()).toEqual(prev);
    } finally { r.dispose(); }
});

it("exact graphics > hybrid coverage keeps independently lit surfaces across fog, transparency and projection order", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(90,1,.01,100);
    r.mode="hybrid"; r.ssr.enabled=false; r.restir.emissiveMeshes=false;
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=false;
    const red=new MeshStandardMaterial({emissive:new Color(2,0,0),color:0,roughness:1});
    const green=new MeshStandardMaterial({emissive:new Color(0,1,0),color:0,roughness:1});
    const back=new Mesh(new PlaneGeometry(48,48),red), strip=new Mesh(new PlaneGeometry(.5,10),green);
    const pane=new Mesh(new PlaneGeometry(8,8),new MeshBasicMaterial({color:new Color(0,0,1),transparent:true,opacity:.5}));
    back.position.z=-24; strip.position.set(.5,0,-16); pane.position.z=-18;
    scene.add(back,strip);
    const shifts=SpatialResolve.rotated4(), k=3*(13*32+16);
    const fog=r.fog; fog.rayTracedSun=false; fog.resolution=[12,12,24]; fog.density=.04; fog.heightFalloff=0; fog.albedo=[0,0,0];
    try {
        for (const [layered,hazy] of [[false,false],[false,true],[true,true]] as const) {
            if (layered) scene.add(pane);
            fog.enabled=hazy;
            const refs:number[][]=[];
            for (const shift of shifts) {
                r.antialiasing={coverage:[shift]}; r.render(scene,camera);
                refs.push(await linearSceneRgb(r));
            }
            for (const perSample of [[],[green,red]]) for (const order of [shifts,[...shifts].reverse(),[...shifts.slice(1),shifts[0]!]]) {
                r.antialiasing={coverage:order,perSample}; r.render(scene,camera);
                const a=await linearSceneRgb(r), snap=r.graphicsSnapshot()!;
                expect(snap.hybridCoverageGuide).toBe(3);
                expect(snap.spatialLayers).toBe(layered?4:0);
                expect(snap.hazeInResolve).toBe(hazy);
                if (!layered) expect(snap.spatialScratchBytes).toBe(32*32*3*4);
                expect(snap.hazePasses).toBe(hazy?4:0);
                if (!hazy) { expect(a[k]).toBeCloseTo(1,2); expect(a[k+1]).toBeCloseTo(.5,2); }
                const errors=a.map((v,i)=>Math.abs(v-refs.reduce((sum,b)=>sum+b[i]!,0)/4));
                const max=Math.max(...errors), at=errors.indexOf(max);
                if (max>=.004) throw new Error(JSON.stringify({layered,order,max,at,actual:a[at],ref:refs.map(b=>b[at])}));
            }
        }
        r.restir.emissiveMeshes=true;
        r.render(scene,camera);
        expect(r.graphicsSnapshot()!.restir).toBe(true);
        r.antialiasing="none"; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.hybridCoverageGuide).toBeNull();
        r.render(scene,camera);
        expect(r.graphicsSnapshot()!.nrdReset).toBe(true);
        r.restir.emissiveMeshes=false; r.antialiasing={coverage:shifts};
        r.render(scene,camera); r.render(scene,camera);
        expect(r.graphicsSnapshot()!.nrdReset).toBe(false);
        r.resetTemporal(); r.render(scene,camera);
        expect(r.graphicsSnapshot()!.nrdReset).toBe(true);
        scene.remove(back,pane); fog.enabled=false;
        for (const order of [shifts,[...shifts].reverse()]) {
            r.antialiasing={coverage:order,temporalBlend:.25}; r.render(scene,camera);
            const a=await linearSceneRgb(r);
            expect(a[k+1]).toBeCloseTo(.5,2);
            expect(r.graphicsSnapshot()!.nrdReset).toBe(false);
        }
        r.antialiasing="taa"; r.render(scene,camera);
        expect(r.graphicsSnapshot()!.taaHistoryBound).toBe(false);
        expect(r.graphicsSnapshot()!.nrdReset).toBe(false);
    } finally { r.dispose(); }
});


it("exact graphics > hybrid coverage samples direct light on either side of a depth edge", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(90,1,.01,100);
    r.mode="hybrid"; r.ssr.enabled=r.restir.emissiveMeshes=false;
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=false;
    const white = new MeshStandardMaterial({color:0xffffff,roughness:1});
    const back = new Mesh(new PlaneGeometry(48,48),white), strip = new Mesh(new PlaneGeometry(.5,10),white);
    back.position.z=-24; strip.position.set(.5,0,-16);
    const cloud = new LightCloud(1,{range:4});
    scene.add(back,strip,cloud);
    const shifts=SpatialResolve.rotated4(), k=3*(15*32+16);
    const orders=[shifts,[...shifts.slice(2),...shifts.slice(0,2)]];
    try {
        for (const near of [false,true]) {
            // The rear light is behind the strip. The front light cannot reach the rear wall.
            cloud.set(0,.5,.5,near?-14:-22,near?16:0,near?0:16,0).markDirty();
            for (const order of orders) {
                r.antialiasing={coverage:order}; r.resetTemporal(); r.render(scene,camera);
                const rgb=await linearSceneRgb(r);
                if (!(rgb[k+Number(!near)]! > .15 && rgb[k+Number(near)]! < .01))
                    throw new Error(JSON.stringify({near,order,color:rgb.slice(k,k+3),restir:r.graphicsSnapshot()!.restir}));
                expect(r.graphicsSnapshot()!.coverageLightSampling).toBe(true);
            }
        }
        // A small off-axis occluder covers the light from the rear receiver, not the camera.
        const measured:number[]=[];
        const blocker = new Mesh(new PlaneGeometry(1.4,2.5),white);
        blocker.position.set(2,.5,-23); blocker.castShadow=true;
        cloud.set(0,3.25,.5,-22,0,0,80).markDirty();
        for (const order of orders) {
            r.antialiasing={coverage:order,perSample:[white]};
            r.resetTemporal();
            for (const occluded of [false,true,false]) {
                if (occluded) scene.add(blocker);
                r.render(scene,camera);
                const blue=(await linearSceneRgb(r))[k+2]!;
                measured.push(blue);
                if (occluded) scene.remove(blocker);
            }
        }
        // With just one possible point light the shadow is binary. No neighbouring light may leak in.
        for (const i of [0,3]) {
            expect(measured[i]).toBeGreaterThan(.15);
            expect(measured[i+1]).toBeLessThan(.001);
            expect(measured[i+2]).toBeCloseTo(measured[i]!,3);
        }
        expect(measured[0]).toBeCloseTo(measured[3]!,3);
        scene.remove(cloud); r.resetTemporal(); r.render(scene,camera);
        expect(r.graphicsSnapshot()!.restir).toBe(false);
        expect(r.graphicsSnapshot()!.coverageLightSampling).toBe(false);
        expect((await linearSceneRgb(r))[k+2]).toBeLessThan(.01);
        // A large light must reach the positive side of its grid bounds too.
        const wide = new LightCloud(1,{range:12}).set(0,-5,.5,-22,400,0,0);
        scene.add(wide);
        for (const order of orders) {
            r.antialiasing={coverage:order}; r.resetTemporal(); r.render(scene,camera);
            expect((await linearSceneRgb(r))[k]).toBeGreaterThan(.05);
        }
        scene.remove(wide);
        const lamp = new Mesh(new PlaneGeometry(1,1),new MeshStandardMaterial({emissive:new Color(0,20,0)}));
        lamp.rotation.y=Math.PI; lamp.position.set(2,.5,-22); scene.add(lamp);
        r.restir.emissiveMeshes=true;
        for (const order of orders) {
            r.antialiasing={coverage:order}; r.restir.emissiveRange=1; r.resetTemporal(); r.render(scene,camera);
            expect((await linearSceneRgb(r))[k+1]).toBeLessThan(.01);
            r.restir.emissiveRange=8; r.resetTemporal(); r.render(scene,camera);
            expect((await linearSceneRgb(r))[k+1]).toBeGreaterThan(.02);
        }
    } finally { r.dispose(); }
});

it("exact graphics > light grid preserves point energy across candidate and mask boundaries", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,100);
    r.mode="hybrid"; r.antialiasing="none";
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=r.ssr.enabled=false;
    const wall=new Mesh(new PlaneGeometry(8,8),new MeshStandardMaterial({roughness:1,color:0xffffff}));
    wall.position.z=-3;
    scene.add(wall);
    const k=3*(15*32+16);
    try {
        let reference=0;
        for (const count of [1,8,9,31,32,33,63,64]) {
            // Same grid cell. Only one point is within range. Move it between ends of the list.
            const lights=new LightCloud(count,{range:1}); scene.add(lights);
            for (const live of [0,count-1]) {
                for (let i=0;i<count;i++) lights.set(i,i === live ? .1 : 3,.1,-2.5,1,0,0);
                lights.markDirty(); r.render(scene,camera);
                const red=(await linearSceneRgb(r))[k]!;
                if (!reference) { expect(red).toBeGreaterThan(.5); reference=red; }
                expect(red).toBeCloseTo(reference,3);
            }
            scene.remove(lights);
        }
        // Only the first source in the second dispatch row can reach the wall.
        const rows=new LightCloud(65537,{range:1});
        for(let i=0;i<65536;i++) rows.set(i,400,0,0,0,0,0);
        rows.set(65536,.1,.1,-2.5,1,0,0);
        scene.add(rows); r.resetTemporal(); r.render(scene,camera);
        expect((await linearSceneRgb(r))[k]).toBeCloseTo(reference,3);
        scene.remove(rows);
        // One local slot cannot exclude the only reachable point. The grid boundary
        // and nonpositive range must not create a second distance cutoff.
        const sparse=new LightCloud(2,{range:1}).set(0,3,.1,-2.5,1,0,0).set(1,.1,.1,-2.5,1,0,0);
        scene.add(sparse);
        r.restir.lightsPerCell=1;
        for (const cellSize of [4,.05]) {
            r.restir.cellSize=cellSize;
            r.resetTemporal(); r.render(scene,camera);
            expect((await linearSceneRgb(r))[k]).toBeCloseTo(reference,3);
        }
        scene.remove(sparse);
        r.restir.cellSize=.25; r.restir.lightsPerCell=96;
        const unbounded=new LightCloud(1,{range:0}).set(0,.1,.1,-2.5,1,0,0);
        scene.add(unbounded);
        r.resetTemporal(); r.render(scene,camera);
        expect((await linearSceneRgb(r))[k]!).toBeGreaterThan(reference);
        scene.remove(unbounded);
        r.restir.cellSize=4;
        // A distant emitter or an in-cell emitter facing away cannot influence the point estimate.
        const point=new LightCloud(1,{range:1}).set(0,.1,.1,-2.5,1,0,0);
        const material=new MeshStandardMaterial({emissive:new Color(0,40,0)});
        const lamp=new Mesh(new PlaneGeometry(.4,.4),material);
        lamp.castShadow=true;
        r.restir.emissiveMeshes=true; scene.add(point,lamp);
        for (const x of [22,1]) {
            lamp.position.set(x,0,-2);
            r.resetTemporal(); r.render(scene,camera);
            const rgb=await linearSceneRgb(r);
            expect(rgb[k]).toBeCloseTo(reference,3);
            expect(rgb[k+1]).toBeLessThan(.001);
        }
        scene.remove(point);
        for (const side of [FrontSide,BackSide,DoubleSide] as const) for (const mirror of [1,-1]) {
            material.side=side; material.needsUpdate=true; lamp.scale.x=mirror;
            r.resetTemporal(); r.render(scene,camera);
            const green=(await linearSceneRgb(r))[k+1]!;
            if (side===FrontSide) expect(green).toBeLessThan(.001);
            else expect(green).toBeGreaterThan(.03);
        }
        scene.remove(lamp);
        const copies=new InstancedMesh(lamp.geometry,material,1);
        copies.castShadow=true;
        copies.position.copy(lamp.position); scene.add(copies);
        material.side=BackSide; material.needsUpdate=true;
        for (const parent of [1,-1]) for (const child of [1,-1]) {
            copies.scale.x=parent;
            copies.setMatrixAt(0,new Matrix4().makeScale(child,1,1));
            r.resetTemporal(); r.render(scene,camera);
            expect((await linearSceneRgb(r))[k+1]).toBeGreaterThan(.03);
        }
        scene.remove(copies);
        // Last projection sees sky. The wall covers one earlier sample, so the measured
        // energy is independent of the spatial denoiser's rotating reconstruction kernel.
        wall.position.x=4+3*Math.tan(Math.PI/6)/32;
        r.antialiasing={coverage:[[-.25,0],[.25,0]]};
        let pair=0;
        for (const count of [1,2,8,9,32,64,65,96,97,192,512]) {
            const lights=new LightCloud(count,{range:1}); scene.add(lights);
            for (let i=0;i<count;i++) lights.set(i,0,0,-2.5,1/count,0,0);
            r.resetTemporal(); r.render(scene,camera);
            const red=(await linearSceneRgb(r))[k]!;
            if (!pair) { expect(red).toBeGreaterThan(.25); pair=red; }
            expect(red).toBeCloseTo(pair,3);
            scene.remove(lights);
        }
    } finally { r.dispose(); }
});

it("exact graphics > light grid rejects obsolete denoiser history at the previous receiver", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,100);
    r.mode="hybrid"; r.antialiasing={coverage:SpatialResolve.rotated4()};
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=r.ssr.enabled=false;
    const wall=new Mesh(new PlaneGeometry(8,8),new MeshStandardMaterial({roughness:1,color:0xffffff}));
    wall.position.z=-3;
    const lights=new LightCloud(3,{range:2});
    lights.set(0,0,0,-2,4,0,0).set(1,.2,0,-2,0,.2,0).set(2,-.2,0,-2,0,.2,0);
    scene.add(wall,lights);
    const k=3*(15*32+16);
    try {
        for (let i=0;i<32;i++) r.render(scene,camera);
        const before=(await linearSceneRgb(r))[k]!;
        expect(before).toBeGreaterThan(.1);
        expect(r.graphicsSnapshot()!.nrdLightConfidence).toBe(false);
        lights.set(0,8,0,-2,4,0,0).markDirty();
        r.render(scene,camera);
        expect(r.graphicsSnapshot()!.nrdLightConfidence).toBe(true);
        const transition=await linearSceneRgb(r);
        const after=transition[k]!;
        if (after > .65*before) throw new Error(JSON.stringify({before,after}));
        r.resetTemporal(); r.render(scene,camera);
        const target=await linearSceneRgb(r);
        expect(Math.abs(transition[k+1]!-target[k+1]!)).toBeLessThan(.03);
        lights.markDirty(); r.render(scene,camera);
        expect(r.graphicsSnapshot()!.nrdLightConfidence).toBe(false);
        lights.set(0,0,0,-2,4,0,0).markDirty();
        r.resetTemporal(); r.render(scene,camera);
        expect(r.graphicsSnapshot()!.nrdLightConfidence).toBe(false);
        const batch=new LightCloud(65,{range:2});
        scene.add(batch);
        r.render(scene,camera);
        for (const count of [64,65]) {
            for (let i=0;i<count;i++) batch.set(i,0,0,-2,0,count*.0001,0);
            batch.markDirty(); r.render(scene,camera);
            expect(r.graphicsSnapshot()!.nrdLightConfidence).toBe(count===64);
        }
    } finally { r.dispose(); }
});

it("exact graphics > light grid retains physical layers when a point source is split", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,100);
    r.mode="hybrid"; r.antialiasing="none";
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=r.ssr.enabled=false;
    const wall=new Mesh(new PlaneGeometry(8,8),new MeshPhysicalMaterial());
    wall.position.z=-3;
    scene.add(wall);
    const results:number[][]=[];
    try {
        for (const layer of [{}, {clearcoat:1,clearcoatRoughness:.4}, {ior:2.4}, {specularColor:new Color(0x00ffff)},
            {sheen:1,sheenColor:new Color(0xff0000)}, {anisotropy:.9,metalness:1,color:0xffffff}]) {
            wall.material=new MeshPhysicalMaterial({roughness:.65,color:0x202020,...layer});
            const readings:number[]=[];
            for (const count of [1,2,128]) {
                const lights=new LightCloud(count,{range:4});
                for (let i=0;i<count;i++) lights.set(i,.25,.1,-2,4/count,4/count,4/count);
                scene.add(lights); r.resetTemporal(); r.render(scene,camera);
                const rgb=await linearSceneRgb(r);
                let energy=0;
                for (let y=8;y<24;y++) for (let x=8;x<24;x++) energy+=rgb[3*(y*32+x)]!;
                readings.push(energy/256);
                scene.remove(lights);
            }
            results.push(readings);
        }
        // One and two contributors resolve directly. The crowded case still uses spatial denoising.
        for (const [one,two,many] of results) {
            expect(one!).toBeGreaterThan(.001);
            expect(two!).toBeCloseTo(one!,3);
            expect(Math.abs(many!/one!-1)).toBeLessThan(.2);
        }
        for (const i of [0,1,2]) {
            const base=results[0]![i]!;
            expect(results[1]![i]!).toBeGreaterThan(1.1*base);
            expect(results[2]![i]!).toBeGreaterThan(2*base);
            expect(results[3]![i]!).toBeLessThan(.75*base);
            expect(results[4]![i]!).toBeGreaterThan(2*base);
        }
    } finally { r.dispose(); }
});

it("exact graphics > light grid preserves independent colors and shadows for two visible point sources", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,100);
    r.mode="hybrid"; r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=r.ssr.enabled=false;
    const wall=new Mesh(new PlaneGeometry(8,8),new MeshPhysicalMaterial({roughness:.5,clearcoat:1,clearcoatRoughness:.32}));
    const blocker=new Mesh(new PlaneGeometry(.24,.8),new MeshStandardMaterial({side:DoubleSide}));
    wall.position.z=-3; blocker.position.set(.38,0,-2.5); blocker.castShadow=true;
    scene.add(wall,blocker);
    try {
        for (const coverage of [false,true]) {
            r.antialiasing=coverage ? {coverage:SpatialResolve.rotated4()} : "none";
            const draw=async (ids:number[])=>{
                const cloud=new LightCloud(ids.length,{range:3});
                ids.forEach((id,i)=>cloud.set(i,id ? .7 : -.7,0,-2,id?0:3,0,id?3:0));
                scene.add(cloud); r.resetTemporal(); r.render(scene,camera);
                const rgb=await linearSceneRgb(r);
                scene.remove(cloud);
                return rgb;
            };
            const red=await draw([0]), blue=await draw([1]);
            const center=3*(15*32+16);
            expect(red[center]!).toBeGreaterThan(.05);
            expect(blue[center+2]!).toBeLessThan(.001);
            expect(Math.max(...blue)).toBeGreaterThan(.1);
            for (const ids of [[0,1],[1,0]]) {
                const both=await draw(ids);
                let max=0;
                for(let i=0;i<both.length;i++) max=Math.max(max,Math.abs(both[i]!-red[i]!-blue[i]!));
                if(max>.003) throw new Error(JSON.stringify({coverage,ids,max}));
            }
        }
    } finally {r.dispose();}
});

it("exact graphics > light grid tests the full segment up to a point lamp", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,500);
    r.mode="hybrid"; r.antialiasing="none";
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=r.ssr.enabled=false;
    const mat=new MeshStandardMaterial({side:DoubleSide,roughness:1});
    const wall=new Mesh(new PlaneGeometry(8,8),mat), blocker=new Mesh(new PlaneGeometry(.1,.1),mat);
    blocker.castShadow=true;
    scene.add(wall,blocker);
    try {
        for (const scale of [1,40]) {
            r.restir.cellSize=4*scale;
            wall.position.z=-3*scale;
            wall.scale.setScalar(scale); blocker.scale.setScalar(scale);
            for (const count of [1,3]) {
                const lights=new LightCloud(count,{range:3*scale});
                for (let i=0;i<count;i++) lights.set(i,.7*scale,0,-2*scale,3*scale*scale/count,0,0);
                scene.add(lights);
                for (const side of [1,-1]) {
                    blocker.position.set(.7*scale,0,(-2+side*.002)*scale);
                    r.resetTemporal(); r.render(scene,camera);
                    const red=(await linearSceneRgb(r))[3*(15*32+16)]!;
                    if(side===1 ? red<.05 : red>.001) throw new Error(JSON.stringify({scale,count,side,red}));
                }
                scene.remove(lights);
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > light grid retains emission when subdividing a large source", async () => {
    const r=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,100);
    r.mode="hybrid"; r.antialiasing="none";
    r.rayTracedGi=r.rayTracedShadows=r.rayTracedReflections=r.ssr.enabled=false;
    r.restir.emissiveMeshes=true; r.restir.emissiveRange=2;
    const wall=new Mesh(new PlaneGeometry(8,8),new MeshStandardMaterial({roughness:1}));
    wall.position.z=-3;
    scene.add(wall);
    const material=new MeshStandardMaterial({emissive:new Color(0,40,0),side:BackSide});
    try {
        let reference=0;
        for (const n of [1,512,513]) {
            const geo=new PlaneGeometry(.4,.4,n,Math.min(n,256));
            const lamp=new Mesh(geo,material);
            lamp.position.set(.7,0,-2); scene.add(lamp);
            r.resetTemporal(); r.render(scene,camera);
            const rgb=await linearSceneRgb(r);
            expect(r.graphicsSnapshot()!.restirEmissiveTriangles).toBe(2*n*Math.min(n,256));
            let green=0;
            for(let y=12;y<20;y++) for(let x=12;x<18;x++) green+=rgb[3*(y*32+x)+1]!/48;
            if (!reference) reference=green;
            if (!(green>.03 && Math.abs(green/reference-1)<.25)) throw new Error(JSON.stringify({n,green,reference}));
            scene.remove(lamp);
        }
    } finally { r.dispose(); }
});

it("exact graphics > light grid uploads only changed emitter slots and refreshes moved ranges", async () => {
    const r=view(), other=view(), scene=new Scene(), camera=new PerspectiveCamera(60,1,.01,100);
    for(const v of [r,other]) {
        v.mode="hybrid"; v.antialiasing="none"; v.restir.emissiveRange=2;
        v.rayTracedGi=v.rayTracedShadows=v.rayTracedReflections=v.ssr.enabled=false;
    }
    const wall=new Mesh(new PlaneGeometry(8,8),new MeshStandardMaterial({roughness:1}));
    wall.position.z=-3;
    const material=new MeshStandardMaterial({emissive:new Color(0,40,0),side:BackSide});
    const lamps=new InstancedMesh(new PlaneGeometry(.4,.4),material,5);
    const move=(slot:number,x:number)=>lamps.setMatrixAt(slot,new Matrix4().makeTranslation(x,0,-2));
    for(let i=0;i<5;i++) move(i,10+i);
    const fixed=new Mesh(new PlaneGeometry(.4,.4,32,32),new MeshStandardMaterial({emissive:new Color(2,0,0),side:BackSide}));
    fixed.position.set(-40,0,-2);
    scene.add(wall,fixed,lamps);
    const draw=async (v:Renderer,count:number,lit:boolean)=>{
        v.resetTemporal(); v.render(scene,camera);
        expect(v.graphicsSnapshot()!.restirEmissiveUploadBytes).toBe(count*64);
        const rgb=await linearSceneRgb(v), green=rgb[3*(15*32+16)+1]!;
        if (lit) expect(green).toBeGreaterThan(.02);
        else expect(green).toBeLessThan(.001);
    };
    try {
        await draw(r,2058,false); await draw(other,2058,false);
        await draw(r,0,false);
        move(3,.7); await draw(r,2,true); await draw(other,2,true);
        move(3,13); move(1,11.5); await draw(r,4,false);
        move(4,.7); await draw(r,2,true);
        // A view that missed an entire edit batch must refresh this mesh, not the static neighbour.
        await draw(other,10,true);
        lamps.position.x=5; await draw(r,10,false);
        lamps.position.x=0; await draw(r,10,true);
        material.side=FrontSide; material.needsUpdate=true; await draw(r,10,false);
        material.side=BackSide; material.needsUpdate=true; await draw(r,10,true);
        scene.remove(fixed); await draw(r,10,true);
        lamps.count=4; await draw(r,8,false);
        lamps.count=5; await draw(r,10,true);
        r.restir.emissiveMeshes=false; await draw(r,0,false);
        r.restir.emissiveMeshes=true; await draw(r,10,true);
    } finally {r.dispose(); other.dispose();}
});
