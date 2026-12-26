import { PerspectiveCamera, Renderer, Scene } from "nova";
import { describe, expect, it } from "nova/test";

describe("fixed graphics", () => {
    it("reports memory pressure without reducing the internal render scale", () => {
        const renderer = new Renderer({ width: 128, height: 96, upscaler: "off" });
        try {
            renderer.vramBudget = 0.001; // Force the pressure branch without allocating a large scene.
            renderer.render(new Scene(), new PerspectiveCamera());
            expect(renderer.videoMemory.degraded).toBe(true);
            expect(renderer.renderScale).toBe(1);
            const first = renderer.graphicsSnapshot()!;
            expect(first.videoMemory!.ageFrames).toBe(0);
            for (const invalid of [-1, NaN, Infinity]) expect(() => { renderer.vramBudget = invalid; }).toThrow("vramBudget");
            expect(renderer.vramBudget).toBe(.001);
            renderer.vramBudget = 16384;
            renderer.render(new Scene(), new PerspectiveCamera());
            const second = renderer.graphicsSnapshot()!;
            expect(second.videoMemory!.budgetMB).toBe(16384);
            expect(second.videoMemory!.ageFrames).toBe(0);
            expect(first.videoMemory!.budgetMB).toBe(.001);
            renderer.render(new Scene(), new PerspectiveCamera());
            expect(renderer.graphicsSnapshot()!.videoMemory!.ageFrames).toBe(1);
        } finally {
            renderer.dispose();
        }
    });
});
