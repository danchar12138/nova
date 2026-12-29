import { BufferAttribute, BufferUsage, Color, createBuffer, createTexture, DataTexture, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, NovaError, PerspectiveCamera, PlaneGeometry,
    PostEffect, Renderer, Scene, SpatialResolve, TemporalResolve, TextureUsage, type GpuTexture, type PostContext } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("exact graphics > temporal resolve preserves linear HDR and caller ownership", async () => {
    const taa = new TemporalResolve();
    const texture = (format: string) => createTexture({ width: 8, height: 8, format, usage: TextureUsage.Sampled | TextureUsage.Storage });
    const current = texture("rgba16float"), output = texture("rgba16float"), history = texture("rgba16float");
    const depth = texture("r32float"), motion = texture("rg32float");
    const args = { current, output, motion, depth, jitter: [0, 0] as const };
    const previous = texture("r32float"), depthHistory = { depth: previous, jitter: args.jitter };
    try {
        for (const invalid of [{ historyScale: 0 }, { historyScale: 1e-60 }, { historyScale: 1e50 }, { historyScale: NaN },
            { mirrorLayer: depth }, { mirrorLayer: output }, { mirrorLayer: current }, { history, mirrorLayer: history },
            { mirrorLayer: history, jitter: "integrated" as const },
            { mirrorMotion: depth }, { mirrorMotion: motion, jitter: "integrated" as const },
            { depthHistory }, { history, depthHistory, jitter: "integrated" as const },
            { history, depthHistory: { ...depthHistory, depth } }, { history, depthHistory: { ...depthHistory, depth: motion } },
            { history, depthHistory: { ...depthHistory, jitter: [0, NaN] as const } },
            { history: output }, { output: current }, { motion: depth }, { blend: NaN }, { jitter: [1, 0] as const }]) {
            let code = "";
            try { taa.dispatch({ ...args, ...invalid }); } catch (error) {
                if (!(error instanceof NovaError)) throw error;
                code = error.code;
            }
            expect(code).toBe("NV-RENDER-0001");
        }
        const hdr = new Uint16Array(8 * 8 * 4);
        // A 4096:1 signal must not be capped by a luminance compression inverse.
        for (let i = 0; i < 64; ++i) hdr.set([0x6c00, 0x6800, 0x3c00, 0x3c00], i * 4);
        current.write(hdr); history.write(hdr);
        motion.write(new Float32Array(128).fill(0.5 / 8)); depth.write(new Float32Array(64));
        previous.write(new Float32Array(64));
        for (const color of [undefined, history]) {
            taa.dispatch({ ...args, mirrorMotion: motion, history: color, depthHistory: color ? depthHistory : undefined });
            const image = await output.read(), view = new DataView(image.data);
            for (let c = 0; c < 3; c++) {
                const actual = view.getUint16(3 * image.rowPitch + 3 * 8 + c * 2, true);
                expect(Math.abs(actual - hdr[c]!)).toBeLessThan(2);
            }
        }
        taa.dispose();
        expect([current, output, depth, motion, history, previous].every(t => !t.disposed)).toBe(true);
    } finally {
        taa.dispose();
        for (const t of [current, output, depth, motion, history, previous]) t.dispose();
    }
});

it("exact graphics > temporal exposure uses both caller and GPU ratios before clipping and rejects invalid history", async () => {
    const pass = new TemporalResolve(), width = 8, height = 8;
    const image = (format: string) => createTexture({width,height,format,usage:TextureUsage.Sampled | TextureUsage.Storage});
    const current = image("rgba16float"), history = image("rgba16float"), output = image("rgba16float");
    const depth = image("r32float"), motion = image("rg32float");
    const buffer = (stride: number) => createBuffer({size:16,stride,usage:BufferUsage.Storage | BufferUsage.CopyDst});
    const state = buffer(16), wrong = buffer(4);
    const args = {current,history,output,depth,motion,jitter:[0,0] as const,blend:.25};
    const put = (t: GpuTexture, red: number) => {
        const data = new Uint16Array(4*width*height);
        for (let y=0;y<height;y++) data.set([red,red,red,0x3c00],4*(width*y+3));
        t.write(data);
    };
    try {
        motion.write(new Float32Array(2*width*height)); depth.write(new Float32Array(width*height).fill(.5));
        put(current,0x3c00); put(history,0x3200); // 1 vs 0.1875
        expect(()=>pass.dispatch({...args,exposureState:wrong})).toThrow("exposureState");
        const center = async () => (await output.readFloats("rgb")).pixels[(3*width+3)*3];
        state.write(Float32Array.of(1,0,0,.5));
        pass.dispatch({...args,historyScale:2,exposureState:state});
        expect(await center()).toBe(.8125); // .25 * 1 + .75 * (.1875 * 2 * 2)
        pass.dispatch({...args,historyScale:4}); expect(await center()).toBe(.8125);
        state.write(Float32Array.of(1,0,0,0));
        pass.dispatch({...args,exposureState:state}); expect(await center()).toBe(1);
        put(history,0x7bff); // Saturated half cannot reconstruct a dimmer exposure.
        pass.dispatch({...args,historyScale:1/131072}); expect(await center()).toBe(1);
        state.dispose(); expect(()=>pass.dispatch({...args,exposureState:state})).toThrow("exposureState");
    } finally {
        pass.dispose();
        for (const t of [current,history,output,depth,motion,state,wrong]) if (!t.disposed) t.dispose();
    }
});

it("exact graphics > fixed and metered exposure changes preserve a one pixel feature across blackouts and toggles", async () => {
    const r = new Renderer({width:96,height:64,present:false,upscaler:"taa"});
    r.mode="raster"; r.gi.enabled=r.ao.enabled=r.caustics.enabled=false;
    const scene = new Scene(), camera = new PerspectiveCamera(90,1.5,.01,100);
    scene.background = new Color(0);
    const line = new Mesh(new PlaneGeometry(1,32), new MeshBasicMaterial({color:0xffffff}));
    line.position.set(.5,0,-32); scene.add(line);
    try {
        for (const mode of [{jitter:[0,0]}, {coverage:SpatialResolve.rotated4(),temporalBlend:.1}] as const) {
            r.antialiasing = mode; r.resetTemporal();
            // Metering reads this frame and changes the next one. Fixed scale applies immediately.
            for (const [fixed,auto,expected,ratio] of [[1,0,1,null],[4,0,4,4],[.25,0,.25,1/16],[1,0,1,4],
                [0,0,0,null],[1,0,1,null],[1,4,1,null],[1,4,4,1],[2,4,8,2],[1,0,1,null],
                [1,.25,1,null],[1,.25,.25,1],[1,0,1,null]] as const) {
                r.toneMappingExposure=fixed; r.autoExposure=auto>0;
                if (auto) r.autoExposureRange=[auto,auto];
                r.render(scene,camera);
                const snapshot = r.graphicsSnapshot()!;
                expect(snapshot.autoExposure).toBe(auto>0);
                expect(snapshot.autoExposureRequested).toBe(auto>0);
                expect(await r.readExposure()).toEqual({frame:snapshot.frame, fixed, automatic:fixed ? expected/fixed : 1,
                    multiplier:expected,nextAutomatic:auto || 1});
                expect(snapshot.taaHistoryScale).toBe(ratio);
                expect(snapshot.taaAutoExposure).toBe(auto>0 && ratio!==null);
                expect((await linearSceneRgb(r))[3*(32*96+48)]).toBe(expected);
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > stationary and translated HDR extrema survive repeated temporal reconstruction exactly", async () => {
    const taa = new TemporalResolve(), width = 93, height = 61;
    const image = (format = "rgba16float") => createTexture({width,height,format,usage:TextureUsage.Sampled | TextureUsage.Storage});
    const current = image(), a = image(), b = image(), motion = image("rg32float"), depth = image("r32float");
    const pattern = (shift: number) => {
        const raw = new Uint16Array(width*height*4);
        for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
            const i = (y*width+x)*4;
            const bright = y >= 30;
            raw.set(bright ? [0x3c00,0x3c00,0x3c00,0x3c00] : [0,0,0,0x3c00],i);
            if (x < 4 || x >= width-4 || x%7 !== 2+shift) continue;
            if (y%7 === 3) raw.set(bright ? [0,0,0] : [0x3c00,0x3c00,0x3c00], i);
            if (y%7 === 6) raw.set([0x7bff,0x0400,0x3800],i);
        }
        return raw;
    };
    try {
        const still = pattern(0), shifted = pattern(1), vectors = new Float32Array(width*height*2);
        depth.write(new Float32Array(width*height).fill(.4));
        for (const jitter of [[0,0],"integrated"] as const) for (const blend of [0,.1,.6]) {
            motion.write(vectors.fill(0)); current.write(still);
            let history: GpuTexture | undefined;
            for (let f=0; f<=10; f++) {
                const output = f%2 ? b : a;
                if (f===10) {
                    for (let i=0;i<vectors.length;i+=2) vectors[i]=-1/width;
                    motion.write(vectors); current.write(shifted);
                }
                taa.dispatch({current,history,output,depth,motion,jitter,blend}); history=output;
                if (f!==1 && f<9) continue;
                const {data,rowPitch} = await output.read(), pixels = new Uint16Array(data), expected = f===10 ? shifted : still;
                for (let y=0;y<height;y++) for (let x=0;x<width*4;x++) {
                    const value = pixels[y*rowPitch/2+x];
                    if (value !== expected[y*width*4+x]) throw new Error(`HDR drift at ${x},${y} frame ${f}, blend ${blend}, jitter ${jitter}: ${value}`);
                }
            }
        }
        // A new measurement above the prior must not first darken, even outside the local variance box.
        motion.write(vectors.fill(0));
        const x=9, y=3, i=4*(y*width+x), previous=still.slice();
        previous.fill(0x3a00,i,i+3); // 0.75 in all three channels
        a.write(previous); current.write(still);
        taa.dispatch({current,history:a,output:b,depth,motion,jitter:[0,0],blend:.25});
        const {pixels}=await b.readFloats("rgb");
        expect(pixels[3*(y*width+x)]).toBe(.8125);
        // A completely unsupported color must still clear in one frame.
        still.fill(0,i,i+3); current.write(still);
        taa.dispatch({current,history:b,output:a,depth,motion,jitter:[0,0],blend:.25});
        expect((await a.readFloats("rgb")).pixels[3*(y*width+x)]).toBe(0);
    } finally {taa.dispose();for (const t of [current,a,b,motion,depth]) t.dispose();}
});

it("exact graphics > fractional projection preserves a linear radiance ramp without ringing into black", async () => {
    const taa = new TemporalResolve(), width = 24, height = 16;
    const image = () => createTexture({width,height,format:"rgba16float",usage:TextureUsage.Sampled | TextureUsage.Storage});
    const current = image(), output = image(), data = new Uint16Array(width*height*4);
    try {
        for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
            const i = 4*(y*width+x);
            data[i] = 0x3c00 + 32*x; data[i+1] = 0x4000 + 32*y;
            data[i+2] = x === 12 ? 0x5800 : 0;
        }
        current.write(data);
        for (const jitter of [[.25,-.125],[-.375,.25],[.125,.375],[-.25,-.25]] as const) {
            taa.dispatch({current,output,jitter});
            const {pixels} = await output.readFloats("rgb");
            for (let y=3; y<height-3; y++) for (let x=3; x<width-3; x++) {
                const i = 3*(y*width+x);
                if (Math.abs(x-12)>1) expect(pixels[i+2]).toBe(0);
                if (Math.abs(x-12)<=2) continue;
                expect(Math.abs(pixels[i]! - (1+(x+jitter[0])/32))).toBeLessThan(.001);
                expect(Math.abs(pixels[i+1]! - (2+(y+jitter[1])/16))).toBeLessThan(.002);
            }
        }
    } finally { taa.dispose(); current.dispose(); output.dispose(); }
});

it("exact graphics > current-only reconstruction preserves texels, phase, HDR and image borders without guides", async () => {
    const taa = new TemporalResolve(), width = 13, height = 7;
    const image = (w = width, h = height) => createTexture({ width: w, height: h, format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage });
    const current = image(), output = image(), large = image(width * 2, height * 2);
    const stripe = new Uint16Array(width * height * 4);
    for (let i = 0; i < width * height; ++i) {
        if (i % width % 2 === 0) stripe[4*i] = 0x4400; // 4.0
        if (Math.floor(i / width) % 2 === 0) stripe[4*i+1] = 0x3c00;
    }
    try {
        current.write(stripe);
        expect(() => taa.dispatch({current, output, jitter: [0,0], history: current})).toThrow("NV-RENDER-0001");
        for (const shift of [0, -.5, .5]) {
            taa.dispatch({ current, output, jitter: [shift,-shift] });
            const { pixels } = await output.readFloats("rgb");
            for (let y = 0; y < height; ++y) for (let x = 0; x < width; ++x) {
                const k = 3*(y*width+x);
                const edgeX = shift < 0 ? 0 : width-1, edgeY = shift > 0 ? 0 : height-1;
                expect(pixels[k]).toBe(shift && x !== edgeX ? 2 : x % 2 ? 0 : 4);
                expect(pixels[k+1]).toBe(shift && y !== edgeY ? .5 : y % 2 ? 0 : 1);
            }
        }
        for (const jitter of ["integrated", [0,0]] as const) {
            taa.dispatch({ current, output: large, jitter });
            const { pixels } = await large.readFloats("rgb");
            expect([0,1,2,3,4,25].map(x => pixels[3*x])).toEqual([4,3,1,1,3,4]);
        }
    } finally { taa.dispose(); current.dispose(); output.dispose(); large.dispose(); }
});

it("exact graphics > independent mirror layer tracks the unshifted footprint at native and double size", async () => {
    const taa = new TemporalResolve();
    const image = (width = 8) => createTexture({width, height:width, format:"rgba16float", usage:TextureUsage.Sampled | TextureUsage.Storage});
    const current = image(), mirrorLayer = image(), native = image(), large = image(16);
    const stripe = new Uint16Array(8*8*4);
    try {
        for (let i=0; i<64; ++i) {
            if (i%8 === 4) stripe[4*i] = 0x3c00;
            if (i%8 < 6) stripe[4*i+3] = 0x4800; // eight rays, masked beyond the right neighbor
        }
        current.write(stripe);
        for (const detailed of [true,false]) {
            if (!detailed) for (let i=0; i<64; ++i) stripe[4*i] = 0x3c00;
            mirrorLayer.write(stripe);
            for (const output of [native,large]) {
                taa.dispatch({current,output,mirrorLayer,jitter:[.5,0]});
                const {pixels} = await output.readFloats("rgb");
                const doubled = output === large;
                expect(pixels[3*(doubled ? 9 : 4)]).toBe(detailed ? (doubled ? .75 : 1) : (doubled ? .25 : .5));
            }
        }
    } finally { taa.dispose(); current.dispose(); mirrorLayer.dispose(); native.dispose(); large.dispose(); }
});

it("exact graphics > temporal input switches reject old layers and preserve stable or downstream layers", () => {
    const r = new Renderer({width: 48, height: 32, present: false, upscaler: "taa"});
    const scene = new Scene(), camera = new PerspectiveCamera(55, 1.5, .01, 50);
    const plane = new Mesh(new PlaneGeometry(2,2), new MeshBasicMaterial({color:0xffffff}));
    plane.position.z = -4; scene.add(plane);
    r.mode = "raster"; r.antialiasing = "taa";
    r.ssr.enabled = r.ao.enabled = r.gi.enabled = false;
    const fog = r.fog;
    fog.rayTracedSun = fog.localShadows = false; fog.resolution = [8,8,16];
    class Pass extends PostEffect {
        readonly name = "probe";
        apply(_ctx: PostContext, input: GpuTexture): GpuTexture { return input; }
    }
    function draw(expected: boolean): void {
        r.render(scene, camera);
        expect(r.graphicsSnapshot()!.taaHistoryBound).toBe(expected);
    }
    try {
        draw(false); draw(true);
        fog.enabled = true; draw(false);
        expect(r.graphicsSnapshot()!.temporalEffectsChanged).toBe(true);
        expect(r.graphicsSnapshot()!.fogCurrentWeight).toBe(1);
        draw(true);
        expect(r.graphicsSnapshot()!.temporalEffectsChanged).toBe(false);
        expect(r.graphicsSnapshot()!.fogCurrentWeight).toBe(Math.fround(fog.temporalWeight));
        // Sky coverage changes compositing but leaves the froxel grid reusable.
        fog.coverSky = !fog.coverSky; draw(false);
        expect(r.graphicsSnapshot()!.fogCurrentWeight).toBe(Math.fround(fog.temporalWeight));
        expect(r.graphicsSnapshot()!.taaStableInputs).toBe(false);
        draw(true);
        r.resetTemporal(); expect(fog.currentWeight).toBe(null); draw(false);
        expect(r.graphicsSnapshot()!.fogCurrentWeight).toBe(1);
        fog.enabled = false; draw(false); draw(true);
        r.effects.add(new Pass()); draw(false); draw(true);
        r.effects.replace("probe", new Pass()); draw(false); draw(true);
        r.sampleEffects.add(new Pass()); draw(false); draw(true);
        r.sampleEffects.replace("probe", new Pass()); draw(false); draw(true);
        r.post.add(new Pass()); draw(true);
        r.post.remove("probe"); draw(true);
        class Once extends Pass {
            override apply(ctx: PostContext, input: GpuTexture): GpuTexture {
                this.enabled = false;
                return super.apply(ctx, input);
            }
        }
        r.effects.replace("probe", new Once()); draw(false); draw(false); draw(true);
        r.resetTemporal(); draw(false); draw(true);
    } finally { r.dispose(); }
});

it("exact graphics > temporal history rotates depth separately from output and retires both on resize", () => {
    class Probe extends PostEffect {
        readonly name = "depth-probe";
        current!: GpuTexture;
        previous?: GpuTexture;
        apply(ctx: PostContext, input: GpuTexture): GpuTexture {
            this.current = ctx.depth;
            this.previous = ctx.depthHistory?.depth;
            return input;
        }
    }
    const r = new Renderer({ width: 32, height: 32, present: false, upscaler: "taa" });
    const scene = new Scene(), camera = new PerspectiveCamera(60, 1, .01, 10), probe = new Probe();
    function draw(bound: boolean): GpuTexture {
        r.render(scene, camera);
        const snapshot = r.graphicsSnapshot()!;
        expect(snapshot.taaHistoryBound).toBe(bound);
        expect(snapshot.taaDepthBound).toBe(bound);
        expect(snapshot.taaDepthBytes).toBe(bound ? 4 * snapshot.renderWidth * snapshot.renderHeight : 0);
        return r.sceneColor;
    }
    try {
        r.mode = "raster"; r.antialiasing = "taa"; r.taaDepthRejection = true;
        r.effects.add(probe);
        r.renderScale = 2;
        const first = draw(false), depth = probe.current;
        const second = draw(true), other = probe.current;
        expect(first === second).toBe(false);
        expect(probe.previous === depth).toBe(true);
        expect(other === depth).toBe(false);
        expect(draw(true) === first).toBe(true);
        expect(probe.previous === other).toBe(true);
        r.renderScale = 1;
        expect(depth.disposed && other.disposed).toBe(true);
        expect(draw(false) === second).toBe(true);
        draw(true);
        r.resize(40, 40);
        expect(first.disposed && second.disposed).toBe(true);
        expect(probe.current.disposed && probe.previous!.disposed).toBe(true);
        draw(false); draw(true);
        r.dispose();
        expect(probe.current.disposed && probe.previous!.disposed).toBe(true);
    } finally { r.dispose(); }
});

it("exact graphics > temporal history distinguishes a skipped resolve from a current-only seed", () => {
    const r = new Renderer({ width: 32, height: 32, present: false, upscaler: "taa" });
    const scene = new Scene(), camera = new PerspectiveCamera(60, 1, .01, 10);
    function draw(bound: boolean | null, scale: number | null = null): void {
        r.render(scene, camera);
        const snapshot = r.graphicsSnapshot()!;
        expect(snapshot.taaHistoryBound).toBe(bound);
        expect(snapshot.taaHistoryScale).toBe(scale);
        expect(snapshot.taaAutoExposure).toBe(false);
    }
    try {
        r.mode = "raster"; r.autoExposure = false; r.toneMappingExposure = 1;
        r.antialiasing = "taa"; draw(false); draw(true, 1);
        r.antialiasing = "none"; draw(null);
        r.antialiasing = "taa"; draw(false); draw(true, 1);
        r.antialiasing = { jitter: "halton", temporalBlend: 1 }; draw(false);
        r.antialiasing = "taa"; r.toneMappingExposure = 2; draw(true, 2);
        r.debugView = "ao"; draw(false); draw(true, 1);
        r.toneMappingExposure = 1; draw(false); draw(true, 1);
        r.resetTemporal(); draw(false); draw(true, 1);
    } finally { r.dispose(); }
});

it("exact graphics > temporal reconstruction matches independent dispatch across motion, cuts and spatial upsampling", async () => {
    const r = new Renderer({ width: 64, height: 40, present: false, upscaler: "taa" });
    const pass = new TemporalResolve();
    const targets = [0, 1].map(() => createTexture({ width: 64, height: 40, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled }));
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1.6, 0.01, 20);
    const strip = new Mesh(new PlaneGeometry(0.3, 1), new MeshBasicMaterial({ color: 0xffffff }));
    strip.position.z = -2;
    scene.add(strip); scene.background = new Color(0);
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    r.mode = "raster";
    r.taaDepthRejection = true;
    let frame = 0, useHistory = false;
    class Compare extends PostEffect {
        readonly name = "compare";
        apply(ctx: PostContext, current: GpuTexture): GpuTexture {
            const aa = r.antialiasing;
            const point = typeof aa === "object" && "jitter" in aa;
            const jitter = aa === "taa" || (point && aa.jitter === "halton") ? TemporalResolve.jitter(frame, 64 / ctx.width)
                : aa === "none" ? [0, 0] as const : point && aa.jitter !== "halton" ? aa.jitter : "integrated";
            const blend = typeof aa === "object" && "temporalBlend" in aa ? aa.temporalBlend : undefined;
            pass.dispatch({ current, motion: ctx.motion, depth: ctx.depth, jitter, blend, output: targets[frame % 2]!,
                history: useHistory ? targets[1 - frame % 2] : undefined, depthHistory: useHistory ? ctx.depthHistory : undefined });
            return current;
        }
    }
    r.effects.add(new Compare());
    try {
        const sequence = [false, true, true, false, true, false, false, false, true, true, false, true, false, true, true, false, true, false, true, false, false, false, true, false, true];
        const shifts = SpatialResolve.rotated4();
        const custom = [
            {coverage: shifts}, shifts, {jitter: [-.375,.25], temporalBlend: .3}, {jitter: [.25,-.125], temporalBlend: .2},
            {jitter: "halton", temporalBlend: 1}, {jitter: "halton"},
        ] as const;
        for (const invalid of [{jitter: [0, .51]}, {jitter: [NaN, 0]}, {jitter: "halton", temporalBlend: NaN},
            {jitter: "halton", coverage: shifts}] as const) {
            r.antialiasing = invalid;
            expect(() => r.render(scene, camera)).toThrow("NV-RENDER-0001");
        }
        for (; frame < sequence.length; ++frame) {
            if (frame === 3) { camera.position.x = 0.4; r.resetTemporal(); }
            if (frame === 5) r.renderScale = 0.5;
            if (frame === 12) r.renderScale = 1;
            if (frame === 15) r.resetTemporal();
            if (frame === 19) r.renderScale = 0.75;
            strip.visible = frame !== 9 && frame !== 16 && frame !== 18;
            strip.position.x = frame * 0.04;
            useHistory = sequence[frame]!;
            r.antialiasing = frame >= 19 ? custom[frame-19]! : frame === 6 ? "none" : frame < 10 || frame >= 17 ? "taa" : frame < 14
                ? {coverage: shifts, temporalBlend: 0.6} : {samples: shifts, temporalBlend: 0.6};
            r.render(scene, camera);
            const snapshot = r.graphicsSnapshot()!;
            expect(snapshot.taaHistoryBound).toBe(useHistory);
            const bound = useHistory && snapshot.pointTemporalBlend !== null;
            expect(snapshot.taaDepthRequested).toBe(r.taaDepthRejection);
            expect(snapshot.taaDepthBound).toBe(bound);
            expect(snapshot.taaDepthBytes).toBe(bound ? 4 * snapshot.renderWidth * snapshot.renderHeight : 0);
            if (frame >= 19) {
                expect(snapshot.pointTemporalBlend).toBe([null,null,.3,.2,1,.1][frame-19]);
                if (frame >= 21) expect([snapshot.jitterXPx,snapshot.jitterYPx]).toEqual(frame === 21 ? [-.375,.25] :
                    frame === 22 ? [.25,-.125] : TemporalResolve.jitter(frame,64/48));
            }
            expect(snapshot.spatialTemporalBlend).toBe(frame >= 10 && frame < 17 ? 0.6 : null);
            const [a, b] = await Promise.all([r.sceneColor.read(), targets[frame % 2]!.read()]);
            const bytes = new Uint8Array(a.data), other = new Uint8Array(b.data);
            let energy = 0;
            for (let y = 0; y < 40; y++) for (let x = 0; x < 64 * 8; x++) {
                const v = bytes[y * a.rowPitch + x]!;
                if (v !== other[y * b.rowPitch + x]) throw new Error(`temporal mismatch frame ${frame}, row ${y}, byte ${x}`);
                if (x % 8 < 6) energy += v;
            }
            expect(energy > 0).toBe(strip.visible);
        }
    } finally { pass.dispose(); r.dispose(); targets.forEach(t => t.dispose()); }
});

it("exact graphics > depth rejection recovers newly visible stripes without blurring the background", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, .01, 100);
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    // At z=-32 one texel spans a pixel. The nearer gray panel spans exactly 12 pixels.
    const pixels = new Uint8Array(192 * 4).fill(255);
    for (let i = 0; i < 192; i++) if (i % 4 >= 2) pixels.fill(0, 4 * i, 4 * i + 3);
    const map = new DataTexture(pixels, 192, 1);
    map.magFilter = map.minFilter = "nearest"; map.generateMipmaps = false;
    const back = new Mesh(new PlaneGeometry(192, 100), new MeshBasicMaterial({ map }));
    const panel = new Mesh(new PlaneGeometry(6, 32), new MeshBasicMaterial({ color: new Color(.5, .5, .5) }));
    back.position.z = -32; panel.position.z = -16; scene.add(back); scene.add(panel);
    try {
        r.render(scene, camera); r.render(scene, camera);
        expect(r.graphicsSnapshot()!.taaDepthBytes).toBe(0);
        r.taaDepthRejection = true;
        for (const speed of [2, -3]) {
            r.resetTemporal();
            r.antialiasing = speed > 0 ? "taa" : { jitter: [0, 0] };
            let last = 0, error = 0, count = 0, revealed = 0;
            for (let n = 0; n <= 25; n++) {
                const center = 48 + (Math.max(8, n) - 16) * speed;
                panel.position.x = (center - 48) / 2; panel.visible = n < 25;
                // Isolate retention from the new frame's reconstruction filter on abrupt removal.
                if (!panel.visible) r.antialiasing = { jitter: [0, 0] };
                r.render(scene, camera);
                expect(r.graphicsSnapshot()!.taaDepthBound).toBe(n > 0);
                const rgb = await linearSceneRgb(r);
                for (let x = 9; x < 87; x++) {
                    const covered = panel.visible && Math.abs(x + .5 - center) < 6;
                    const expected = covered ? .5 : x % 4 < 2 ? 1 : 0;
                    const delta = Math.abs(rgb[3 * (32 * 96 + x)]! - expected);
                    if (n >= 8) { error += delta; count++; }
                    if (!covered && Math.abs(x + .5 - last) < 6) {
                        expect(delta).toBeLessThan(.02); revealed++;
                    }
                }
                last = center;
            }
            expect(revealed).toBe(16 * Math.abs(speed) + 12);
            expect(error / count).toBeLessThan(.04);
        }
        camera.near = .02; camera.updateProjectionMatrix();
        r.render(scene, camera); expect(r.graphicsSnapshot()!.taaDepthBytes).toBe(0);
        r.render(scene, camera); expect(r.graphicsSnapshot()!.taaDepthBound).toBe(true);
        r.taaDepthRejection = false;
        r.render(scene, camera); expect(r.graphicsSnapshot()!.taaDepthBytes).toBe(0);
        expect(r.graphicsSnapshot()!.taaDepthRequested).toBe(false);
        r.taaDepthRejection = 1 as unknown as boolean;
        expect(() => r.render(scene, camera)).toThrow("taaDepthRejection");
    } finally { r.dispose(); }
});

it("exact graphics > moving subpixel strips retain analytic coverage and limit frame residual", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "taa" });
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, 0.01, 100);
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    scene.background = new Color(0);
    // At z=-32 one world unit spans exactly one pixel. Integrate the visible intervals of each strip.
    const geometry = new PlaneGeometry(0.55, 20), material = new MeshBasicMaterial({ color: 0xffffff });
    const centers = Array.from({ length: 61 }, (_, i) => (i - 30) * 1.65);
    for (const x of centers) {
        const strip = new Mesh(geometry, material);
        strip.position.set(x, 0, -32); scene.add(strip);
    }
    try {
        let error = 0, residual = 0, count = 0;
        const previous = new Float64Array(96);
        for (let n = 0; n < 32; ++n) {
            camera.position.x = Math.max(0, n - 15) * 0.205;
            r.render(scene, camera);
            const rgb = await linearSceneRgb(r);
            if (n < 15) continue;
            for (let x = 8; x < 88; x++) {
                const left = x - 48 + camera.position.x;
                let coverage = 0;
                for (const c of centers) coverage += Math.max(0, Math.min(left + 1, c + 0.275) - Math.max(left, c - 0.275));
                const delta = rgb[3 * (32 * 96 + x)]! - coverage;
                if (n > 15) { error += Math.abs(delta); residual += Math.abs(delta - previous[x]!); count++; }
                previous[x] = delta;
            }
        }
        expect(error / count).toBeLessThan(0.18);
        expect(residual / count).toBeLessThan(0.15);
    } finally { r.dispose(); }
});

it("exact graphics > a new occluder and a newly exposed gap reject unsupported history immediately", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "taa" });
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    const camera = new PerspectiveCamera(90, 1.5, 0.01, 100);
    const white = new MeshBasicMaterial({color:0xffffff}), black = new MeshBasicMaterial({color:0});
    const panel = new Mesh(new PlaneGeometry(5,32),black);
    const back = new Mesh(new PlaneGeometry(128,128),white);
    const left = new Mesh(new PlaneGeometry(64,32),white), right = new Mesh(left.geometry,white);
    panel.position.z = left.position.z = right.position.z = -16;
    back.position.z = -32;
    try {
        for (const gap of [false,true]) {
            const scene = new Scene(); scene.background = new Color(0);
            if (gap) scene.add(left,right);
            else scene.add(back,panel);
            r.resetTemporal();
            for (let f = 0; f < 10; f++) {
                const covered = f >= 4 && f < 8;
                panel.visible = covered;
                left.position.x = covered ? -34.5 : -32; right.position.x = -left.position.x;
                r.render(scene,camera);
                const rgb = await linearSceneRgb(r);
                for (let x = 45; x <= 50; x++) {
                    const value = rgb[3*(32*96+x)]!;
                    expect(Math.abs(value - (covered ? 0 : 1))).toBeLessThan(0.001);
                }
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > moving fine detail over a gradient preserves contrast and clears when hidden", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "taa" });
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, 0.01, 100);
    const g = new PlaneGeometry(192,128);
    g.setAttribute("color",new BufferAttribute(new Float32Array([.05,.05,.05,.4,.4,.4,.05,.05,.05,.4,.4,.4]),3));
    const back = new Mesh(g,new MeshBasicMaterial({vertexColors:true})); back.position.z = -64;
    scene.add(back);
    try {
        r.render(scene,camera);
        const background = await linearSceneRgb(r);
        expect(background[3*(32*96+90)]! - background[3*(32*96+6)]!).toBeGreaterThan(0.25);
        for (const light of [true,false]) {
            const strips = new InstancedMesh(new PlaneGeometry(.55,20),new MeshBasicMaterial({color:light?0xffffff:0}),39);
            scene.add(strips); r.resetTemporal();
            let energy = 0, residual = 0;
            const previous = new Float64Array(96);
            for (let f = 0; f <= 32; f++) {
                const ideal = new Float64Array(96);
                for (let k = 0; k < 39; k++) {
                    const center = (k-19)*1.9 + (f-16)*.167;
                    strips.setMatrixAt(k,new Matrix4().makeTranslation(center,0,-32));
                    for (let x = 0; x < 96; x++) ideal[x] += Math.max(0,Math.min(x+1,48+center+.275)-Math.max(x,48+center-.275));
                }
                strips.visible = f < 32; r.render(scene,camera);
                const rgb = await linearSceneRgb(r);
                for (let x = 0; x < 96; x++) {
                    const i = 3*(32*96+x), base = background[i]!, delta = rgb[i]! - base;
                    if (f === 32) { expect(Math.abs(delta)).toBeLessThan(.01); continue; }
                    const signal = delta / ((light ? 1 : 0) - base), error = signal - ideal[x]!;
                    if (f >= 8) { energy += signal; residual += Math.abs(error-previous[x]!); }
                    previous[x] = error;
                }
            }
            expect(energy/(24*39*.55)).toBeGreaterThan(.65);
            expect(energy/(24*39*.55)).toBeLessThan(1.15);
            expect(residual/(24*96)).toBeLessThan(.095);
            scene.remove(strips);
        }
    } finally { r.dispose(); }
});

it("exact graphics > integrated coverage preserves the first frame and reduces diagonal motion residual", async () => {
    const r = new Renderer({width: 48, height: 32, present: false, upscaler: "off"});
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, .01, 100);
    scene.background = new Color(0);
    const strip = new Mesh(new PlaneGeometry(.55, 100), new MeshBasicMaterial({color: 0xffffff}));
    scene.add(strip);
    strip.rotation.z = Math.PI / 3;
    const coverage = SpatialResolve.rotated4(), c = Math.cos(strip.rotation.z), s = Math.sin(strip.rotation.z);
    // Exact area below an oblique cut through a unit square, by inclusion-exclusion.
    const sq = (x: number) => Math.max(0, x) ** 2;
    const cdf = (x: number) => (sq(x) - sq(x-c) - sq(x-s) + sq(x-c-s)) / (2*c*s);
    let first: number[] = [], spatialResidual = 0;
    try {
        for (const temporalBlend of [NaN, -1, 1.001]) {
            r.antialiasing = {coverage, temporalBlend};
            expect(() => r.render(scene, camera)).toThrow("NV-RENDER-0001");
        }
        for (const temporalBlend of [undefined, .6]) {
            r.antialiasing = {coverage, temporalBlend};
            const previous = new Float64Array(48 * 32);
            let residual = 0, energy = 0, expected = 0;
            for (let frame = 0; frame <= 24; ++frame) {
                const offset = (frame-12)*.23;
                strip.position.set(offset*c, offset*s, -16); strip.visible = frame < 24;
                r.render(scene, camera);
                const rgb = await linearSceneRgb(r);
                if (!frame) {
                    if (temporalBlend === undefined) first = rgb;
                    else expect(rgb).toEqual(first);
                }
                if (!strip.visible) { expect(Math.max(...rgb)).toBe(0); continue; }
                for (let y = 2; y < 30; ++y) for (let x = 2; x < 46; ++x) {
                    const i = y*48+x, v = rgb[3*i]!;
                    const t = offset - (x-24)*c + (y+1-16)*s;
                    const area = cdf(t+.275) - cdf(t-.275), delta = v - area;
                    if (frame >= 4) { residual += Math.abs(delta - previous[i]!); energy += v; expected += area; }
                    previous[i] = delta;
                }
            }
            expect(Math.abs(energy/expected - 1)).toBeLessThan(.1);
            if (temporalBlend === undefined) spatialResidual = residual;
            else expect(residual / spatialResidual).toBeLessThan(.82);
        }
    } finally { r.dispose(); }
});

it("exact graphics > fast thin foregrounds with mixed motion retain contrast through a stop and clear on disappearance", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "off" });
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, .01, 100);
    const coverage = SpatialResolve.rotated4();
    try {
        for (const dark of [false,true]) {
            scene.background = new Color(dark ? 0xffffff : 0);
            const strip = new Mesh(new PlaneGeometry(.55,40), new MeshBasicMaterial({color:dark ? 0 : 0xffffff}));
            scene.add(strip);
            for (const temporalBlend of [undefined,.6]) {
                r.antialiasing = {coverage,temporalBlend}; r.resetTemporal();
                const previous = new Float64Array(96);
                let error = 0, residual = 0, energy = 0, stopped = 0;
                for (let frame=0;frame<=32;frame++) {
                    const offset = (Math.min(frame,24)-12)*1.27;
                    strip.position.set(offset,0,-32); strip.visible = frame < 32;
                    r.render(scene,camera);
                    const rgb = await linearSceneRgb(r);
                    for (let x=0;x<96;x++) {
                        const red = rgb[3*(32*96+x)]!, signal = dark ? 1-red : red;
                        if (frame===32) { expect(Math.abs(signal)).toBeLessThan(.001); continue; }
                        const left = x-48-offset;
                        const area = Math.max(0,Math.min(left+1,.275)-Math.max(left,-.275));
                        const delta = signal-area;
                        if (frame>=4 && frame<24) {
                            error += Math.abs(delta); energy += signal; residual += Math.abs(delta-previous[x]!);
                        }
                        if (frame>=25) stopped += Math.abs(delta);
                        previous[x] = delta;
                    }
                }
                expect(Math.abs(energy/(20*.55)-1)).toBeLessThan(.1);
                expect(error/20).toBeLessThan(.15);
                expect(residual/20).toBeLessThan(.27);
                expect(stopped/7).toBeLessThan(.15);
            }
            scene.remove(strip);
        }
    } finally { r.dispose(); }
});

it("exact graphics > half-pixel motion across depth layers stays close to integrated coverage on both axes", async () => {
    const r = new Renderer({ width: 64, height: 64, present: false, upscaler: "off" });
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1, .01, 100);
    const wall = new Mesh(new PlaneGeometry(160, 160), new MeshBasicMaterial({color: 0xffffff}));
    wall.position.z = -64;
    scene.background = new Color(0);
    scene.add(wall);
    r.antialiasing = {coverage: SpatialResolve.rotated4(), temporalBlend: .6};
    try {
        for (const horizontal of [false, true]) {
            const geometry = horizontal ? new PlaneGeometry(80, .55) : new PlaneGeometry(.55, 80);
            const lines = new InstancedMesh(geometry, new MeshBasicMaterial({color: horizontal ? 0 : 0xffffff}), 7);
            wall.visible = horizontal;
            scene.add(lines); r.resetTemporal();
            const previous = new Float64Array(64);
            let error = 0, residual = 0, energy = 0;
            for (let frame = 0; frame <= 32; frame++) {
                const expected = new Float64Array(64);
                for (let k = 0; k < 7; k++) {
                    const u = (k-3)*5.8 + (frame-16)*.54;
                    lines.setMatrixAt(k, new Matrix4().makeTranslation(horizontal ? 0 : u, horizontal ? -u : 0, -32));
                    for (let x = 0; x < 64; x++) {
                        const left = x-32-u;
                        expected[x] += Math.max(0, Math.min(left+1, .275)-Math.max(left, -.275));
                    }
                }
                lines.visible = frame < 32;
                r.render(scene, camera);
                const rgb = await linearSceneRgb(r);
                for (let x = 0; x < 64; x++) {
                    const red = rgb[3*(horizontal ? x*64+32 : 32*64+x)]!;
                    const signal = horizontal ? 1-red : red;
                    if (frame === 32) { expect(Math.abs(signal)).toBeLessThan(.001); continue; }
                    const delta = signal-expected[x]!;
                    if (frame >= 8) {
                        energy += signal;
                        error += Math.abs(delta);
                        residual += Math.abs(delta-previous[x]!);
                    }
                    previous[x] = delta;
                }
            }
            const count = 24*7;
            expect(Math.abs(energy/(count*.55)-1)).toBeLessThan(.065);
            expect(error/count).toBeLessThan(.135);
            expect(residual/count).toBeLessThan(.22);
            scene.remove(lines);
        }
    } finally { r.dispose(); }
});

it("exact graphics > low rest weights preserve fractional motion of integrated strips without extra projections", async () => {
    const r = new Renderer({width:96,height:64,present:false,upscaler:"off"});
    r.mode="raster"; r.gi.enabled=r.ao.enabled=r.caustics.enabled=false;
    const scene = new Scene(), camera = new PerspectiveCamera(90,1.5,.01,100);
    const strips = new InstancedMesh(new PlaneGeometry(.55,100),new MeshBasicMaterial({color:0xffffff}),13);
    scene.add(strips); scene.background = new Color(0);
    const coverage = SpatialResolve.rotated4();
    try {
        for (const speed of [.23,-1.27]) {
            r.antialiasing = {coverage,temporalBlend:.1}; r.resetTemporal();
            const last = new Float64Array(96);
            let error=0, residual=0, actual=0, expected=0;
            for (let frame=0; frame<=40; frame++) {
                const ideal = new Float64Array(96);
                for (let k=0;k<13;k++) {
                    const x = (k-6)*5.8 + (frame-20)*speed;
                    strips.setMatrixAt(k,new Matrix4().makeTranslation(x,0,-32));
                    for (let i=0;i<96;i++) ideal[i]+=Math.max(0,Math.min(i+1,x+48.275)-Math.max(i,x+47.725));
                }
                strips.visible = frame<40; r.render(scene,camera);
                expect(r.graphicsSnapshot()?.spatialSamples).toBe(4);
                const rgb=await linearSceneRgb(r);
                for (let i=2;i<94;i++) {
                    const value=rgb[3*(32*96+i)]!;
                    if (frame===40) {expect(value).toBe(0); continue;}
                    const d=value-ideal[i]!;
                    if (frame>=8) {
                        actual+=value; expected+=ideal[i]!;
                        error+=Math.abs(d); residual+=Math.abs(d-last[i]!);
                    }
                    last[i]=d;
                }
            }
            expect(Math.abs(actual/expected-1)).toBeLessThan(.09);
            expect(error/(32*92)).toBeLessThan(.028);
            expect(residual/(32*92)).toBeLessThan(.036);
        }
    } finally {r.dispose();}
});

it("exact graphics > delayed readback retains the frame and the two automatic exposure factors at submission", async () => {
    const r = new Renderer({width:16,height:16,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new PerspectiveCamera(60,1,.01,100);
    scene.background = new Color(0xffffff);
    const unavailable = () => r.readExposure().then(() => false, e => String(e).includes("completed render"));
    try {
        expect(await unavailable()).toBe(true);
        r.mode="raster"; r.autoExposure=true;
        for (const range of [[0,1],[2,1],[1,Infinity],[1e-70,1]] as [number,number][]) {
            r.autoExposureRange=range;
            expect(()=>r.render(scene,camera)).toThrow("autoExposureRange");
        }
        r.autoExposureRange=[4,4]; r.autoExposureSpeed=-1;
        expect(()=>r.render(scene,camera)).toThrow("autoExposureSpeed");
        r.autoExposureSpeed=2;
        r.render(scene,camera);
        const first = r.readExposure();
        r.toneMappingExposure=2; r.render(scene,camera);
        const second = r.readExposure();
        r.autoExposure=false; r.toneMappingExposure=.5; r.render(scene,camera);
        expect(await first).toEqual({frame:1,fixed:1,automatic:1,multiplier:1,nextAutomatic:4});
        expect(await second).toEqual({frame:2,fixed:2,automatic:4,multiplier:8,nextAutomatic:4});
        expect(await r.readExposure()).toEqual({frame:3,fixed:.5,automatic:1,multiplier:.5,nextAutomatic:1});
        r.autoExposure=true; r.autoExposureRange=[0,1];
        expect(()=>r.render(scene,camera)).toThrow("autoExposureRange");
        expect(await unavailable()).toBe(true);
    } finally { r.dispose(); }
    expect(await unavailable()).toBe(true);
});
