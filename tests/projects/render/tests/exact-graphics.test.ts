import { linearSceneRgb } from "./linear-scene-rgb";
import { AreaDownsample, createTexture, TextureUsage, ACESFilmicToneMapping, NoToneMapping, LinearToneMapping, AgXToneMapping, NeutralToneMapping, ACES2ToneMapping, Atmosphere, WindField, Color, ReinhardToneMapping, CineonToneMapping, Scene, PerspectiveCamera, Mesh, InstancedMesh, Matrix4, MeshBasicMaterial, PlaneGeometry, NovaError, Renderer, nativeService, param, renderConfig } from "nova";
import { expect, it, nextFrame, waitFrames } from "nova/test";

it("exact graphics > reports submitted frames and retains pixel identity across scene edits", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 10), mesh = new Mesh(new PlaneGeometry(2, 2));
    camera.position.z = 1;
    try {
        expect(renderer.graphicsSnapshot()).toBeNull();
        scene.add(mesh);
        renderer.render(scene, camera);
        expect(renderer.graphicsSnapshot()?.instances).toBe(1);
        expect(renderer.sceneSnapshot().total).toBe(1);
        const pending = renderer.inspectPixel(8, 8);
        scene.remove(mesh);
        renderer.render(scene, camera);
        const pixel = await pending;
        expect(pixel.objectId).toBe(mesh.id);
        expect(pixel.materialId).toBe(mesh.material.id);
        expect((await renderer.inspectPixel(8, 8)).kind).toBe("empty");
    } finally { renderer.dispose(); }
});

function codeOf(fn: () => void): string {
    try { fn(); } catch (e) { if (e instanceof NovaError) return e.code; throw e; }
    return "no error";
}

it("exact graphics > refuses unavailable renderer backends without publishing a partial renderer", () => {
    const host = globalThis as { __novaRenderer?: Renderer };
    const first = host.__novaRenderer;
    for (const upscaler of ["dlss", "fsr"] as const) {
        if (upscaler === renderConfig.upscaler) continue;
        expect(codeOf(() => new Renderer({ width: 32, height: 32, upscaler }).dispose())).toBe("NV-UPSCALE-0003");
        expect(host.__novaRenderer === first).toBe(true);
    }
});

it("exact graphics > rejects unavailable RR, invalid quality and frame generation before changing the renderer", () => {
    const r = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    try {
        const before = [r.denoiser, r.quality, r.renderScale, r.frameGeneration].join(":");
        expect(codeOf(() => { r.denoiser = "rr"; })).toBe("NV-RENDER-0004");
        expect(codeOf(() => { r.quality = "invalid" as "quality"; })).toBe("NV-UPSCALE-0003");
        for (const frames of [0, 1.5, 5, NaN]) {
            expect(codeOf(() => { r.frameGeneration = frames; })).toBe("NV-UPSCALE-0003");
        }
        if (!nativeService("upscaler", { op: "info" }).streamline) {
            expect(codeOf(() => { r.frameGeneration = 2; })).toBe("NV-UPSCALE-0003");
        }
        expect([r.denoiser, r.quality, r.renderScale, r.frameGeneration].join(":")).toBe(before);
        r.denoiser = "nrd"; r.quality = "balanced";
        expect(r.denoiser).toBe("nrd"); expect(r.quality).toBe("balanced");
    } finally { r.dispose(); }
});

it("exact graphics > validates every native field before committing even one change", () => {
    const info = () => nativeService("upscaler", { op: "info" });
    const before = info();
    const quality = before.quality === "balanced" ? "quality" : "balanced";
    for (const invalid of [{ frameGeneration: 5 }, { frameGeneration: -1 }, { frameGeneration: 1.5 }, { frameGeneration: 4294967297 },
        { frameGeneration: 2, reflex: false }, { reflex: "off" }, { quality: "fast" }, { upscaler: "dlss" }]) {
        const reply = nativeService("upscaler", { op: "set", quality, ...invalid });
        expect(reply.error).toBe("NV-UPSCALE-0003");
        expect(typeof reply.message).toBe("string");
        const after = info();
        for (const key of ["quality", "reflex", "frameGeneration", "upscaler"]) expect(after[key]).toBe(before[key]);
    }
    if (before.upscaler !== "dlss") {
        expect(nativeService("upscaler", { op: "optimal", width: 64, height: 32 }).error).toBe("NV-UPSCALE-0003");
    }
});

it("exact graphics > GPU adaptation never turns a measured render scale into a project request", async () => {
    const r = new Renderer({ width: 64, height: 48, upscaler: "off", present: false });
    const scene = new Scene(), camera = new PerspectiveCamera();
    try {
        const scale = param("render.scale", 1);
        r.renderScale = 0.625;
        r.minRenderScale = 0.375;
        r.vramBudget = 0.001;
        r.frameBudget = 0.0001;
        for (let i = 0; i < 32 && r.renderScale !== 0.375; ++i) {
            r.render(scene, camera);
            await nextFrame();
        }
        expect(r.renderScale).toBe(0.375);
        expect(scale.value).toBe(0.375);
        r.render(scene, camera);
        expect(r.graphicsSnapshot()!.requestedScale).toBe(0.625);
        expect(r.renderWidth).toBe(24);
        const pressured = r.graphicsSnapshot()!.videoMemory!;
        expect(pressured.degraded).toBe(true);
        r.vramBudget = 16384;
        r.render(scene, camera);
        expect(r.graphicsSnapshot()!.videoMemory!.budgetMB).toBe(16384);
        expect(pressured.budgetMB).toBe(0.001);
        expect(r.renderScale).toBe(0.375);
        r.frameBudget = 0;
        expect([r.renderWidth, scale.value]).toEqual([40, 0.625]);
        r.resize(80, 64);
        expect([r.renderWidth, scale.value]).toEqual([50, 0.625]);
        r.quality = r.quality;
        expect([r.renderWidth, scale.value]).toEqual([80, 1]);
    } finally { r.dispose(); }
});

it("exact graphics > ctl can skip an auxiliary renderer and observes changes without another frame", () => {
    const auxiliary = new Renderer({ width: 32, height: 32, upscaler: "off", present: false, controls: false });
    const target = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    try {
        const exposure = param("render.exposure", 1);
        target.toneMappingExposure = 3;
        expect(exposure.value).toBe(3);
        exposure.value = 2;
        expect(target.toneMappingExposure).toBe(2);
        expect(auxiliary.toneMappingExposure).toBe(1);
        const bounces = param("render.pt.bounces", 1);
        bounces.value = 2.4;
        expect(bounces.value).toBe(2);
        expect(target.pt.bounces).toBe(2);
    } finally { target.dispose(); auxiliary.dispose(); }
});

it("exact graphics > rejects invalid explicit resolution budgets without changing fixed settings", () => {
    const r = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    try {
        const before = [r.frameBudget, r.minRenderScale, r.renderScale].join(":");
        for (const budget of [-1, NaN, Infinity, -Infinity]) {
            expect(codeOf(() => { r.frameBudget = budget; })).toBe("NV-UPSCALE-0003");
        }
        for (const scale of [0.249, 1.001, NaN, Infinity, -Infinity]) {
            expect(codeOf(() => { r.minRenderScale = scale; })).toBe("NV-UPSCALE-0003");
        }
        expect([r.frameBudget, r.minRenderScale, r.renderScale].join(":")).toBe(before);
        r.frameBudget = 0;
        r.minRenderScale = 0.25;
        r.minRenderScale = 1;
        expect(r.frameBudget).toBe(0);
        expect(r.minRenderScale).toBe(1);
    } finally { r.dispose(); }
});

it("exact graphics > keeps reference at native resolution even with an explicit playable frame budget", () => {
    const r = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    try {
        r.frameBudget = 1;
        r.renderScale = 0.5;
        r.mode = "reference";
        expect(codeOf(() => { r.renderScale = 0.5; })).toBe("NV-UPSCALE-0003");
        expect(codeOf(() => { r.renderScale = NaN; })).toBe("NV-UPSCALE-0003");
        expect(r.renderScale).toBe(1);
        expect(r.renderWidth).toBe(32);
        r.mode = "raster";
        expect(r.frameBudget).toBe(1);
        expect(r.renderScale).toBe(0.5);
        expect(r.renderWidth).toBe(16);
    } finally { r.dispose(); }
});

it("exact graphics > does not replay disposed renderer values or publish refused ctl changes", () => {
    const first = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    const exposure = param<number>("render.exposure", 1);
    const denoiser = param<string>("render.denoiser", "auto");
    try {
        exposure.value = 3;
        expect(first.toneMappingExposure).toBe(3);
        expect(codeOf(() => { denoiser.value = "rr"; })).toBe("NV-RENDER-0004");
        expect(denoiser.value).toBe(first.denoiser);
    } finally { first.dispose(); }
    const next = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    try {
        expect(next.toneMappingExposure).toBe(1);
        expect(param<number>("render.exposure", 1).value).toBe(1);
        expect(next.mode).toBe(renderConfig.mode);
    } finally { next.dispose(); }
});

it("exact graphics > executes the selected transfer on GPU and rejects unsupported modes", async () => {
    const r = new Renderer({ width: 8, height: 8, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 10);
    scene.background = new Color(1, 1, 1);
    try {
        r.antialiasing = "none";
        const x = 1 - 0.004;
        const film = ((x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06)) ** 2.2;
        for (const [mode, name, mapped] of [[ReinhardToneMapping, "reinhard", 0.5], [CineonToneMapping, "cineon", film]] as const) {
            r.toneMapping = mode;
            for (const invalid of [5, NaN, "constructor", "aces22"]) {
                expect(codeOf(() => { r.toneMapping = invalid as never; })).toBe("NV-RENDER-0001");
                expect(r.toneMapping).toBe(mode);
            }
            r.render(scene, camera);
            expect(r.graphicsSnapshot()?.toneMapping).toBe(name);
            const image = await r.outputTexture.read(), pixels = new Uint8Array(image.data);
            const encoded = 255 * (1.055 * mapped ** (1 / 2.4) - 0.055);
            for (let y = 0; y < 8; y++) for (let col = 0; col < 8; col++) for (let c = 0; c < 3; c++) {
                expect(Math.abs(pixels[y * image.rowPitch + col * 4 + c]! - encoded)).toBeLessThan(2);
            }
        }
    } finally { r.dispose(); }
});

it("exact graphics > has no authored night light, exposure schedule or wind by default", () => {
    const air = new Atmosphere(), wind = new WindField();
    expect(air.nightSky).toEqual([0, 0, 0]);
    expect(wind.sample(12, 3, 4)).toEqual([0, 0]);
    expect([NoToneMapping, LinearToneMapping, ACESFilmicToneMapping, AgXToneMapping, NeutralToneMapping, ACES2ToneMapping]).toEqual([0, 1, 4, 6, 7, 8]);
    air.dispose();
});

it("exact graphics > validates before resizing and preserves project scale across output changes", async () => {
    const extra = { width: 32, height: 32, unknownOption: true };
    expect(codeOf(() => new Renderer(extra).dispose())).toBe("NV-RENDER-0001");
    expect(codeOf(() => new Renderer({ width: 3.5 }).dispose())).toBe("NV-RENDER-0001");
    const r = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    scene.background = new Color(0xff0000);
    try {
        r.renderScale = 0.5;
        const output = r.outputTexture;
        for (const n of [0, -1, 0.5, 16385, NaN, Infinity]) {
            expect(codeOf(() => r.resize(n, 64))).toBe("NV-RENDER-0001");
            expect(codeOf(() => r.resize(64, n))).toBe("NV-RENDER-0001");
        }
        expect(output.disposed).toBe(false);
        expect(r.outputTexture).toBe(output);
        expect(r.width).toBe(32);
        r.resize(80, 48);
        r.render(scene, camera);
        const shot = await r.outputTexture.read();
        expect(shot.width).toBe(80);
        expect(shot.height).toBe(48);
        expect(new Uint8Array(shot.data)[47 * shot.rowPitch + 79 * 4]!).toBeGreaterThan(0);
        expect(r.renderWidth).toBe(40);
        expect(r.renderHeight).toBe(24);
        expect(r.graphicsSnapshot()!.requestedScale).toBe(0.5);
        r.quality = r.quality;
        expect(r.renderWidth).toBe(80);
        expect(r.renderHeight).toBe(48);
    } finally { r.dispose(); }
});

it("exact graphics > HDR settings reject invalid changes and do not create substitute SDR targets", () => {
    const r = new Renderer({ width: 16, height: 16, present: false });
    try {
        r.paperWhiteNits = 250;
        r.peakNits = 1200;
        for (const v of [NaN, Infinity, 19, 1001]) expect(codeOf(() => { r.paperWhiteNits = v; })).toBe("NV-RENDER-0001");
        for (const v of [NaN, Infinity, 79, 10001]) expect(codeOf(() => { r.peakNits = v; })).toBe("NV-RENDER-0001");
        expect(r.paperWhiteNits).toBe(250);
        expect(r.peakNits).toBe(1200);
        expect(r.hdrHudlessTexture).toBeNull();
        expect(!!r.hdrOutputTexture).toBe(r.hdrOutput);
    } finally { r.dispose(); }
});

it("exact graphics > explicit supersampling uses real scene samples and reduces linear HDR before tone mapping", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "off" });
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    r.renderScale = 2;
    expect([r.renderScale, r.renderWidth, r.renderHeight]).toEqual([2,192,128]);
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, 0.01, 100);
    scene.background = new Color(0);
    const mesh = new InstancedMesh(new PlaneGeometry(.55,20),new MeshBasicMaterial({color:0xffffff}),39);
    scene.add(mesh);
    try {
        for (let frame = 0; frame < 5; frame++) {
            for (let k = 0; k < 39; k++) mesh.setMatrixAt(k,new Matrix4().makeTranslation((k-19)*1.9 + frame*.167,0,-32));
            r.render(scene,camera);
            const rgb = await linearSceneRgb(r);
            let energy = 0;
            for (let x = 0; x < 96; x++) energy += rgb[3*(32*96+x)]!;
            expect(energy).toBeGreaterThan(39*.55*.75);
            expect(energy).toBeLessThan(39*.55*1.15);
            expect(r.graphicsSnapshot()?.renderScale).toBe(2);
            expect(r.graphicsSnapshot()?.taaHistoryBound).toBeNull();
            expect(r.graphicsSnapshot()?.downsample).toBe("area");
        }
        expect(() => { r.renderScale = 2.01; }).toThrow("NV-UPSCALE-0003");
    } finally { r.dispose(); }
});

it("exact graphics > oversized supersampling preserves the last valid dimensions and resources", () => {
    const r = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    try {
        r.renderScale = 2;
        const old = r.outputTexture;
        expect(() => r.resize(8193,32)).toThrow("NV-RENDER-0001");
        expect(old.disposed).toBe(false);
        expect([r.width,r.renderWidth,r.renderScale]).toEqual([32,64,2]);
        expect(() => { r.renderScale = 2.1; }).toThrow("NV-UPSCALE-0003");
    } finally { r.dispose(); }
});

it("exact graphics > supersampled HDR matches an independent render and reduction through scene edits and UI", async () => {
    const r = new Renderer({ width: 47, height: 31, present: false, upscaler: "taa" });
    const ref = new Renderer({ width: 47, height: 31, present: false, upscaler: "taa", controls: false });
    const filter = new AreaDownsample();
    const expected = createTexture({width:47,height:31,format:"rgba16float",usage:TextureUsage.Storage | TextureUsage.CopySrc});
    const ui = createTexture({width:47,height:31,format:"rgba8unorm",usage:TextureUsage.Sampled | TextureUsage.CopyDst});
    const mark = new Uint8Array(47*31*4); mark.set([255,0,255,255],4*(47+1)); ui.write(mark);
    const camera = new PerspectiveCamera(90,47/31,.01,100), scene = new Scene();
    scene.background = new Color(0);
    const front = new Mesh(new PlaneGeometry(5.7,8.2),new MeshBasicMaterial({color:new Color(4,1,.5),opacity:.65,transparent:true}));
    const back = new Mesh(new PlaneGeometry(11.2,12.5),new MeshBasicMaterial({color:new Color(.25,2,0)}));
    front.position.z = -15.5; back.position.z = -20; scene.add(front,back);
    try {
        for (const renderer of [r,ref]) {
            renderer.mode = "raster"; renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
        }
        r.ui = ui;
        for (const [scale,aa,history] of [[1.5,false,null],[1.5,true,false],[1.5,true,true],[2,true,false],[2,true,true],[2,false,null],[2,true,false]] as const) {
            r.renderScale = scale;
            ref.resize(Math.round(47*scale), Math.round(31*scale));
            r.antialiasing = ref.antialiasing = aa ? "taa" : "none";
            front.position.x += .17;
            r.render(scene,camera); ref.render(scene,camera);
            expect(r.upscaling).toBe(false);
            expect(r.graphicsSnapshot()?.taaHistoryBound).toBe(history);
            expect(r.graphicsSnapshot()?.downsample).toBe("area");
            expect([r.sceneColor.width,r.sceneColor.height]).toEqual([47,31]);
            expect((await r.inspectPixel(Math.floor(r.renderWidth/2),Math.floor(r.renderHeight/2))).objectId).toBe(back.id);
            filter.dispatch(ref.sceneColor,expected);
            const [a,b,screen] = await Promise.all([r.sceneColor.read(),expected.read(),r.outputTexture.read()]);
            const actual = new Uint8Array(a.data), manual = new Uint8Array(b.data);
            for (let y=0;y<31;y++) for (let x=0;x<47*8;x++) {
                if (actual[a.rowPitch*y+x] !== manual[b.rowPitch*y+x]) throw new Error(`HDR mismatch at ${x},${y} scale=${scale} taa=${aa}`);
            }
            const pixel = new Uint8Array(screen.data,screen.rowPitch+4,4);
            expect([...pixel]).toEqual([255,0,255,255]);
        }
        r.ui = null; r.resize(7,5); expect([r.renderWidth,r.renderHeight]).toEqual([14,10]);
        r.renderScale = 1; r.render(scene,camera);
        expect([r.renderWidth,r.renderHeight]).toEqual([7,5]);
        expect(r.graphicsSnapshot()?.taaHistoryBound).toBe(false);
        expect(r.graphicsSnapshot()?.downsample).toBeNull();
        r.dispose(); expect(ui.disposed).toBe(false);
    } finally { r.dispose(); ref.dispose(); filter.dispose(); expected.dispose(); ui.dispose(); }
});

it("exact graphics > completed frames release cached attachments through repeated scale changes", async () => {
    const cached = () => nativeService("gpu.resources", {}).cachedFramebuffers as number;
    await waitFrames(10);
    const baseline = cached();
    const r = new Renderer({width:64,height:48,present:false,upscaler:"taa"});
    const s = new Scene(), c = new PerspectiveCamera(60,4/3,.1,10);
    const plane = new Mesh(new PlaneGeometry(1,1),new MeshBasicMaterial({color:0xffffff}));
    plane.position.z = -2; s.add(plane); r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    try {
        r.render(s,c); await waitFrames(10);
        const live = cached();
        expect(live).toBeGreaterThan(baseline);
        for (let i = 0; i < 12; i++) {
            r.renderScale = i%2 ? 1 : 2;
            r.render(s,c);
            // The first target is disposed before this frame is submitted. Both draws must survive.
            if (i%2) await nextFrame();
        }
        await waitFrames(10);
        expect(cached()).toBe(live);
        expect((await linearSceneRgb(r))[3*(24*64+32)]!).toBeGreaterThan(.95);
        r.renderScale = 2; r.render(s,c); r.frameBudget = 0.0001;
        for (let i = 0; i < 32 && r.renderScale > 1; i++) { r.render(s,c); await nextFrame(); }
        expect(r.renderScale).toBeLessThan(1.01);
        r.frameBudget = 0; r.render(s,c);
        expect(r.renderScale).toBe(2);
        expect(r.graphicsSnapshot()?.taaHistoryBound).toBe(false);
    } finally { r.dispose(); }
    await waitFrames(10);
    expect(cached()).toBe(baseline);
});

it("exact graphics > observation follows successful presentations, not controls or failed views", () => {
    const host = globalThis as unknown as { __nova: { ctl(method: string, params: object): unknown };
        __novaGraphics?: unknown; __novaRenderer?: Renderer };
    const read = () => host.__nova.ctl("graphics.get", {});
    const scene = new Scene(), camera = new PerspectiveCamera();
    const a = new Renderer({ width: 32, height: 32, upscaler: "off" });
    const b = new Renderer({ width: 48, height: 32, upscaler: "off", controls: false });
    try {
        a.render(scene, camera);
        const first = a.graphicsSnapshot()!;
        expect(Object.isFrozen(first)).toBe(true);
        expect(read() === first).toBe(true);
        b.render(scene, camera);
        expect(host.__novaRenderer === a).toBe(true);
        expect(read() === b.graphicsSnapshot()).toBe(true);
        a.dispose();
        expect(read() === b.graphicsSnapshot()).toBe(true);
        expect((host.__nova.ctl("scene.render", {}) as {total:number}).total).toBe(0);
        b.taaDepthRejection = 1 as unknown as boolean;
        expect(codeOf(() => b.render(scene, camera))).toBe("NV-RENDER-0001");
        expect(read()).toBeNull();
        expect(host.__novaGraphics === undefined).toBe(true);
        expect(codeOf(() => host.__nova.ctl("scene.render", {}))).toBe("NV-CTL-0001");
        b.taaDepthRejection = true;
        b.render(scene, camera);
        expect(read() === b.graphicsSnapshot()).toBe(true);
        expect(first.width).toBe(32);
    } finally { a.dispose(); b.dispose(); }
    expect(read()).toBeNull();
});
