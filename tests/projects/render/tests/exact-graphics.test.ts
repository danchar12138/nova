import { ACESFilmicToneMapping, NoToneMapping, LinearToneMapping, AgXToneMapping, NeutralToneMapping, ACES2ToneMapping, Atmosphere, WindField, Color, ReinhardToneMapping, CineonToneMapping, Scene, PerspectiveCamera, Mesh, PlaneGeometry, NovaError, Renderer, nativeService, param, renderConfig } from "nova";
import { expect, it, nextFrame } from "nova/test";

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
