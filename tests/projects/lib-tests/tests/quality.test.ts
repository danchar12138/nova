import { applyQuality, detectQuality, PerspectiveCamera, qualityPresets, rayTracingSupported, Renderer, renderConfig, Scene, type QualityPreset } from "nova";
import { describe, expect, it } from "nova/test";

describe("fixed quality tiers", () => {
    it("uses the same default regardless of adapter and honors an explicit project tier", () => {
        const config = renderConfig as { preset: string; adapter: typeof renderConfig.adapter };
        const { preset, adapter } = config;
        try {
            config.preset = "auto";
            for (const simulatedAdapter of [adapter, { ...adapter, name: "WARP", vramMB: 0, software: true }]) {
                config.adapter = simulatedAdapter;
                expect(detectQuality().preset).toBe("high");
                const renderer = { mode: "raster", renderScale: 0.75, frameBudget: 16, ao: {}, gi: {}, ssr: {} };
                const apply = (tier: QualityPreset | "auto") => applyQuality(renderer as unknown as Renderer, tier);
                if (rayTracingSupported()) {
                    expect(apply("auto")).toBe("high");
                    expect(renderer.ao).toEqual({ enabled: true, slices: 2, steps: 8 });
                } else {
                    expect(() => apply("auto")).toThrow("requires DXR 1.1");
                    expect(renderer.frameBudget).toBe(16);
                }
                config.preset = "low";
                expect(apply("auto")).toBe("low");
                expect(renderer.frameBudget).toBe(0);
                expect(renderer.mode).toBe("raster");
                expect(renderer.renderScale).toBe(0.75);
                config.preset = "auto";
            }
        } finally {
            config.preset = preset;
            config.adapter = adapter;
        }
        for (const tier of Object.values(qualityPresets)) expect(tier.frameBudgetMs).toBe(0);
    });

    it("reports memory pressure without reducing the internal render scale", () => {
        const renderer = new Renderer({ width: 128, height: 96, upscaler: "off" });
        try {
            renderer.vramBudget = 0.001; // Force the pressure branch without allocating a large scene.
            renderer.render(new Scene(), new PerspectiveCamera());
            expect(renderer.videoMemory.degraded).toBe(true);
            expect(renderer.renderScale).toBe(1);
        } finally {
            renderer.dispose();
        }
    });
});
