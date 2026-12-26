import { describe, expect, it } from "nova/test";
import { display, requestFullscreen, windowState } from "nova";

describe("headless display", () => {
    it("distinguishes the render size from a real window and rejects fullscreen", () => {
        expect(display.width > 0 && display.height > 0).toBe(true);
        expect(windowState()).toBe(null);
        expect(requestFullscreen(true)).toBe(false);
        expect(requestFullscreen(false)).toBe(false);
    });
});
