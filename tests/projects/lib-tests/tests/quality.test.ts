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
        } finally {
            renderer.dispose();
        }
    });
});
