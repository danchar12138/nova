import { BufferUsage, Color, createBuffer, createComputePipeline, createTexture, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry,
    PostEffect, Renderer, Scene, shaderSources, SlangMaterial, SpatialResolve, TextureUsage, type GpuTexture, type PostContext } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("exact graphics > custom spatial sum preserves HDR, signed channels, alpha and input ownership", async () => {
    const sum = new SpatialResolve();
    const texture = (width: number) => createTexture({ width, height: 1, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.CopySrc | TextureUsage.CopyDst });
    const t = texture(1), other = texture(2);
    const pixel = async () => Array.from(new Float32Array((await t.read()).data, 0, 4));
    try {
        expect(() => sum.resolve(t)).toThrow("NV-RENDER-0001");
        t.write(new Float32Array([8,-1,0,.5])); sum.add(t);
        expect(() => sum.add(other)).toThrow("NV-RENDER-0001");
        expect(() => sum.resolve(other)).toThrow("NV-RENDER-0001");
        t.write(new Float32Array([0,0,2,1])); sum.add(t); sum.resolve(t);
        expect(await pixel()).toEqual([4,-.5,1,.75]);
        expect(sum.count).toBe(2);
        sum.reset(); sum.add(other); sum.resolve(other); sum.dispose();
        expect(sum.count).toBe(0);
        expect(other.disposed).toBe(false);
        sum.add(t); sum.resolve(t); expect(await pixel()).toEqual([4,-.5,1,.75]);
        other.dispose(); sum.reset();
        expect(() => sum.add(other)).toThrow("NV-RENDER-0001");
    } finally { sum.dispose(); t.dispose(); if (!other.disposed) other.dispose(); }
});

function raster() {
    const r = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    r.mode = "raster"; r.autoExposure = r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    r.antialiasing = SpatialResolve.rotated4();
    return r;
}

for (const shared of [false,true]) it(`exact graphics > ${shared ? "centroid" : "full"} coverage follows moving subpixel lines on both axes with no missing or stale frames`, async () => {
    const r = raster(), scene = new Scene(); scene.background = new Color(0);
    if (shared) r.antialiasing = {coverage:SpatialResolve.rotated4()};
    const line = new Mesh(new PlaneGeometry(.55,16), new MeshBasicMaterial({color:0xffffff}));
    line.position.z = -16; scene.add(line);
    const perspective = new PerspectiveCamera(90,1,.01,100), ortho = new OrthographicCamera(-16,16,16,-16,0,100);
    try {
        for (const camera of [perspective, ortho]) for (const horizontal of [false,true]) {
            const original = camera.projectionMatrix.elements.slice();
            line.rotation.z = horizontal ? Math.PI / 2 : 0;
            let energy = 0, error = 0;
            for (let f = 0; f <= 24; f++) {
                const a = (f-12)*.15;
                line.visible = f < 24;
                line.position.set(horizontal ? 0 : a, horizontal ? -a : 0, -16);
                r.render(scene,camera);
                const pixels = await linearSceneRgb(r);
                let total = 0;
                for (let x = 0; x < 32; x++) {
                    const value = pixels[3*(horizontal ? 32*x+16 : 32*16+x)]!;
                    const coverage = Math.max(0, Math.min(x+1,16+a+.275)-Math.max(x,16+a-.275));
                    if (line.visible) error += Math.abs(value-coverage);
                    total += value;
                }
                if (line.visible) expect(total).toBeGreaterThan(.49);
                else expect(total).toBe(0);
                energy += total;
            }
            expect(Math.abs(energy/(24*.55)-1)).toBeLessThan(.04);
            expect(error/(24*.55)).toBeLessThan(.22);
            expect(camera.projectionMatrix.elements).toEqual(original);
        }
        expect(r.info.frame).toBe(100);
    } finally { r.dispose(); }
});

it("exact graphics > spatial visibility uses last shift, composite averages linear color before one project effect", async () => {
    const r = raster(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    scene.background = new Color(0,0,1);
    const mesh = new Mesh(new PlaneGeometry(.4,4), new MeshBasicMaterial({color:0xff0000}));
    mesh.position.set(.25,0,-16); scene.add(mesh);
    let effects = 0, calls = 0;
    r.effects.add(new class extends PostEffect {
        readonly name = "spatial-probe";
        apply(_ctx: PostContext, input: GpuTexture): GpuTexture { effects++; return input; }
    }());
    try {
        const shifts: [number, number][] = [[-.25,0],[.25,0]];
        r.antialiasing = shifts;
        for (let i = 0; i < 2; i++) {
            r.render(scene,camera);
            const k = 3*(16*32+16);
            expect((await linearSceneRgb(r)).slice(k,k+3)).toEqual([.5,0,.5]);
            expect((await r.inspectPixel(16,16)).objectId).toBe(i ? undefined : mesh.id);
            const snapshot = r.graphicsSnapshot()!;
            expect(snapshot.spatialSamples).toBe(2);
            expect(snapshot.spatialShiftsPx).toEqual(shifts);
            expect(snapshot.jitterXPx).toBe(shifts[1]![0]);
            shifts.reverse();
            expect(snapshot.spatialShiftsPx).toEqual(shifts.slice().reverse());
        }
        const mat = new MeshBasicMaterial({ color: 0x00ff00 }); mat.transparent = true; mat.opacity = .5;
        const front = new Mesh(new PlaneGeometry(6,6),mat); front.position.z = -8; scene.add(front);
        r.render(scene,camera);
        const k = 3*(16*32+16);
        expect((await linearSceneRgb(r)).slice(k,k+3)).toEqual([.25,.5,.25]);
        front.material = new SlangMaterial({ file: "graphics-variant.slang", params: () => { calls++; return {}; } });
        r.resize(24,24); r.antialiasing = SpatialResolve.rotated4(); r.render(scene,camera);
        expect(calls).toBe(1); expect(effects).toBe(4);
        expect((await linearSceneRgb(r)).slice(3*(12*24+12),3*(12*24+13))).toEqual([1,2,0]);
        r.antialiasing = "taa"; r.render(scene,camera);
        expect(r.graphicsSnapshot()?.taaHistoryBound).toBe(false);
        expect(r.graphicsSnapshot()?.spatialShiftsPx).toBeNull();
        for (const invalid of [[], [[0,NaN]], [[.51,0]]] as [number,number][][]) {
            r.antialiasing = invalid; expect(() => r.render(scene,camera)).toThrow("NV-RENDER-0001");
        }
        expect(r.info.frame).toBe(5);
    } finally { r.dispose(); }
});

it("exact graphics > four regular shifts agree with 2x raster through HDR, crossing edges and UI", async () => {
    const r = raster(), grid = raster(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const ui = createTexture({ width: 32, height: 32, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const mark = new Uint8Array(32*32*4); mark.set([255,0,255,255],4*33); ui.write(mark);
    scene.background = new Color(.25,.5,1);
    const back = new Mesh(new PlaneGeometry(13.13,9.37), new MeshBasicMaterial({color:new Color(.5,4,0)}));
    const front = new Mesh(new PlaneGeometry(4.71,7.18), new MeshBasicMaterial({color:new Color(8,1,0),transparent:true,opacity:.5}));
    back.position.z = -16; front.position.z = -12; scene.add(back,front);
    try {
        r.antialiasing = [[-.25,-.25],[.25,-.25],[-.25,.25],[.25,.25]];
        grid.antialiasing = "none"; grid.renderScale = 2; r.ui = ui;
        for (const x of [-6.1,-3.7,0,4.17,6.1]) {
            front.position.x = x;
            r.render(scene,camera); grid.render(scene,camera);
            const [a,b,screen] = await Promise.all([linearSceneRgb(r),linearSceneRgb(grid),r.outputTexture.read()]);
            expect(Math.max(...a.map((v,i) => Math.abs(v-b[i]!)))).toBeLessThan(.001);
            expect([...new Uint8Array(screen.data,screen.rowPitch+4,4)]).toEqual([255,0,255,255]);
        }
    } finally { r.dispose(); grid.dispose(); ui.dispose(); }
});

it("exact graphics > batched spatial resolve handles aliases, signed HDR, nonfinite pixels and table growth", async () => {
    const sum = new SpatialResolve();
    const usage = TextureUsage.Storage | TextureUsage.CopySrc | TextureUsage.CopyDst;
    const a = createTexture({width: 2, height: 1, format: "rgba32float", usage: usage | TextureUsage.Sampled});
    const b = createTexture({width: 2, height: 1, format: "rgba32float", usage});
    const pixels = async () => Array.from(new Float32Array((await b.read()).data, 0, 8));
    try {
        a.write(new Float32Array([8,-2,0,.5, 2,NaN,4,5]));
        b.write(new Float32Array([0,0,2,1, 1,2,3,4]));
        sum.add(b);
        expect(() => sum.combine([],b)).toThrow("NV-RENDER-0001");
        expect(() => sum.combine([a,b,a],b)).toThrow("NV-RENDER-0001");
        expect(() => sum.combine([b],a)).toThrow("NV-RENDER-0001");
        sum.combine([a,b],b);
        expect(await pixels()).toEqual([4,-1,1,.75, .5,1,1.5,2]);
        sum.combine(Array(41).fill(a),b);
        const grown = await pixels();
        // A non-power-of-two divisor may use a rounded reciprocal. Allow one float32 step.
        expect(Math.max(...grown.slice(0,4).map((v,i) => Math.abs(v-[8,-2,0,.5][i]!)))).toBeLessThan(1e-6);
        expect(grown.slice(4)).toEqual([0,0,0,0]);
        sum.combine([b],b);
        expect(await pixels()).toEqual(grown);
        expect(sum.count).toBe(1);
        sum.resolve(b);
        expect(await pixels()).toEqual([0,0,2,1, 1,2,3,4]);
        sum.dispose(); sum.combine([a,b],b);
        expect(await pixels()).toEqual([4,-1,1,.75, .5,1,1.5,2]);
    } finally { sum.dispose(); a.dispose(); b.dispose(); }
});

it("exact graphics > texture index uploads preserve dependencies on failure and reject indirect read/write aliases", async () => {
    const usage = BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc;
    const table = createBuffer({size:8,stride:4,usage}), wrong = createBuffer({size:8,stride:8,usage});
    const a = createTexture({width:1,height:1,format:"rgba32float",usage:TextureUsage.Storage | TextureUsage.Sampled});
    const b = createTexture({width:1,height:1,format:"rgba32float",usage:TextureUsage.Sampled});
    const out = createTexture({width:1,height:1,format:"rgba32float",usage:TextureUsage.Storage});
    const pass = createComputePipeline({file:"nova/coverage_layer.slang",entry:"main"});
    try {
        const textures = [a];
        table.writeTextureIndices(textures,"storage"); textures[0] = b;
        expect(table.storageTextures[0]).toBe(a);
        expect(() => table.writeTextureIndices([a,b],"storage")).toThrow("NV-GPU-0007");
        expect(() => table.writeTextureIndices([b,b,b],"sampled")).toThrow("NV-GPU-0007");
        expect(() => wrong.writeTextureIndices([a],"sampled")).toThrow("NV-GPU-0007");
        expect(new Uint32Array(await table.read())[0]).toBe(a.uavIndex);
        expect(table.storageTextures[0]).toBe(a);
        const bind = () => pass.dispatch({sources:table,output:a.uav,size:[1,1],count:1,inPlace:0},[1]);
        table.sampledTextures = [a];
        expect(() => pass.dispatch({sources:table,output:out.uav,size:[1,1],count:1,inPlace:0},[1])).toThrow("NV-GPU-0007");
        table.writeTextureIndices([a,b],"sampled");
        expect(table.storageTextures.length).toBe(0);
        expect(Array.from(new Uint32Array(await table.read()))).toEqual([a.srvIndex,b.srvIndex]);
        expect(bind).toThrow("NV-GPU-0007");
        table.writeTextureIndices([],"sampled");
        expect(table.sampledTextures.length).toBe(0);
    } finally { pass.dispose(); table.dispose(); wrong.dispose(); a.dispose(); b.dispose(); out.dispose(); }
});

it("exact graphics > projection effects pair moving coverage with its depth, motion and camera before averaging", async () => {
    const r = raster(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const line = new Mesh(new PlaneGeometry(.4,4),new MeshBasicMaterial({color:0xff0000}));
    scene.background = new Color(0,0,1); scene.add(line);
    const calls: number[][] = [];
    let disposed = 0, merged = 0;
    const effect = r.sampleEffects.add(new class extends PostEffect {
        readonly name = "sample alignment";
        readonly pass = createComputePipeline({file:"sample-alignment.slang"});
        apply(c: PostContext, input: GpuTexture) {
            const {index, count, shiftPx} = c.sample!;
            calls.push([c.frame,index,count,...shiftPx]);
            const output = c.acquire(), linear = c.linearDepth();
            expect(linear === c.linearDepth()).toBe(true);
            this.pass.dispatchThreads({frame:c.frameBuffer, color:input, linear, motion:c.motion,
                shift:shiftPx, output:output.uav}, [c.width,c.height]);
            return output;
        }
        dispose() { this.pass.dispose(); disposed++; }
    }());
    r.effects.add(new class extends PostEffect {
        readonly name = "merged";
        apply(c: PostContext, input: GpuTexture) {
            expect(c.sample).toBeUndefined(); merged++; return input;
        }
    }());
    try {
        const shifts: [number,number][] = [[-.25,0],[.25,0]];
        for (const forward of [false,true]) {
            if (forward) line.material = new SlangMaterial({file:"graphics-variant.slang"});
            for (const shared of [false,true]) for (let order=0;order<2;order++) {
                r.antialiasing = shared ? {coverage:shifts} : shifts;
                line.position.set(0,0,-16); r.render(scene,camera);
                calls.length = 0;
                const frame = r.info.frame;
                line.position.x = .25; r.render(scene,camera);
                expect(calls).toEqual(shifts.map((shift,i)=>[frame,i,2,...shift]));
                const snap = r.graphicsSnapshot()!;
                expect(snap.sampleEffectPasses).toBe(2);
                expect(snap.spatialScratchBytes).toBe(32*32*(shared ? 20 : 16));
                const k = (16*32+16)*3, rgb = await linearSceneRgb(r);
                expect(rgb[k]).toBe(.5); expect(rgb[k+1]).toBe(0);
                expect(Math.abs(rgb[k+2]!-.125)).toBeLessThan(.00025);
                expect(merged).toBe(r.info.frame);
                shifts.reverse();
            }
        }
        scene.remove(line);
        effect.enabled = false; r.render(scene,camera);
        expect(r.graphicsSnapshot()?.sampleEffectPasses).toBe(0);
        expect(r.graphicsSnapshot()?.spatialScratchBytes).toBe(32*32*4);
        effect.enabled = true; r.resize(24,24);
        r.antialiasing = {coverage:Array.from({length:32},(_,i)=>shifts[i%2]!)};
        r.render(scene,camera);
        expect(r.graphicsSnapshot()?.sampleEffectPasses).toBe(32);
        expect((await linearSceneRgb(r)).every(x=>x===0)).toBe(true);
        r.antialiasing = "none"; r.render(scene,camera);
        expect(r.graphicsSnapshot()?.sampleEffectPasses).toBe(1);
        expect(r.graphicsSnapshot()?.spatialScratchBytes).toBe(0);
        expect(r.sampleEffects.remove(effect.name)).toBe(true);
    } finally { r.dispose(); }
    expect(disposed).toBe(1);
});

it("exact graphics > forward motion follows coverage, displacement and independent transparent weights in one draw", async () => {
    const r = raster(), scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,.01,10);
    camera.position.z = 2; scene.background = new Color(0);
    const file = "graphics-variant.slang", mesh = new Mesh(new PlaneGeometry(1.5,1.5),new SlangMaterial({file}));
    scene.add(mesh); r.antialiasing = "none";
    let motion!: GpuTexture;
    r.effects.add(new class extends PostEffect {
        readonly name = "submitted motion";
        apply(c: PostContext, input: GpuTexture) { motion = c.motion; return input; }
    }());
    try {
        for (const [defines,alpha,dx,dy] of [
            [["CLIP","ALPHA=0.25"],.25,0,0],
            [["CLIP","ALPHA=0.5","SHIFT_X=0.125"],.5,-.03125,0],
            [["CLIP","ALPHA=0.75"],.75,-.0625,0],
            [["EXPLICIT"],.25,-.09375,.046875],
        ] as const) for (const mode of (defines[0] === "EXPLICIT" ? ["auto","shader"] as const : ["auto"] as const)) {
            const material = new SlangMaterial({file,defines,transparent:true,motion:mode,maxDisplacement:.125}).clone();
            expect(material.motion).toBe(mode);
            mesh.material = material;
            mesh.position.x = 0; r.render(scene,camera);
            mesh.position.x = .125; r.render(scene,camera);
            const rgb = await linearSceneRgb(r), data = (await motion.readFloats()).pixels;
            for (const x of [14,18]) {
                const i = 16*32+x, clipped = x < 16 && defines[0] === "CLIP";
                expect(rgb[3*i]).toBe(clipped ? 0 : alpha);
                expect(Math.abs(data[2*i]!-(clipped ? 0 : dx))).toBeLessThan(.0001);
                expect(Math.abs(data[2*i+1]!-(clipped ? 0 : dy))).toBeLessThan(.0001);
            }
        }
        const calls = createBuffer({ size:4, stride:4, usage:BufferUsage.Storage | BufferUsage.CopySrc | BufferUsage.CopyDst });
        try {
            mesh.material = new SlangMaterial({file,defines:["COUNT_CALLS"],params:{calls:calls.uav}});
            for (const samples of [1,4]) {
                r.antialiasing = samples === 1 ? "none" : {coverage:SpatialResolve.rotated4()};
                calls.write(new Uint32Array(1)); r.render(scene,camera);
                expect(new Uint32Array(await calls.read())[0]).toBe(samples);
            }
            expect(shaderSources(file).some(p => p.defines.includes("COUNT_CALLS") && p.sources?.includes(`shaders/${file}`))).toBe(true);
        } finally { calls.dispose(); }
        expect(() => new SlangMaterial({file,defines:["NOVA_FORWARD_SOURCE=x"]})).toThrow("NV-RENDER-0001");
        expect(() => new SlangMaterial({file,motion:"manual" as "auto"})).toThrow("NV-RENDER-0001");
    } finally { r.dispose(); }
});

it("exact graphics > toggling projection effects keeps the coverage pipeline and invalidates incompatible history", () => {
    const r = raster(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const fx = r.sampleEffects.add(new class extends PostEffect {
        readonly name = "depth access";
        apply(c: PostContext, input: GpuTexture) { c.linearDepth(); return input; }
    }());
    try {
        r.antialiasing = {coverage:SpatialResolve.rotated4(),temporalBlend:.25};
        let previous = false;
        let defines: readonly string[] | null = null;
        for (const enabled of [false,false,true,true,false,false]) {
            fx.enabled = enabled;
            r.render(scene,camera);
            const snap = r.graphicsSnapshot()!;
            if (defines) expect(snap.resolveDefines).toEqual(defines);
            else defines = snap.resolveDefines;
            expect(snap.taaHistoryBound).toBe(snap.frame > 1 && previous === enabled);
            expect(snap.sampleEffectPasses).toBe(enabled ? 4 : 0);
            expect(snap.spatialLayers).toBe(enabled ? 4 : 0);
            expect(snap.spatialIdleBytes).toBe(previous && !enabled ? 32*32*36 : 0);
            previous = enabled;
        }
    } finally { r.dispose(); }
});
