import { Scene, PerspectiveCamera, Mesh, PlaneGeometry, NovaError, Renderer, nativeService, param, renderConfig } from "nova";
import { expect, it } from "nova/test";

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
        r.renderScale = 0.5;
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
