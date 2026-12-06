// The demo with a real (small, off-screen) renderer: the three render modes, the weather and the day-night state.
import { Renderer } from "nova";
import { describe, expect, it, waitFrames } from "nova/test";
import { Demo } from "../src/demo";

function makeDemo(): { renderer: Renderer; demo: Demo } {
    const renderer = new Renderer({ width: 320, height: 180, present: false });
    const demo = new Demo(renderer, { terrainSize: 1024, hud: false, audio: false, lakes: [], hour: 9, weather: "clear" });
    return { renderer, demo };
}

async function run(demo: Demo, frames: number): Promise<void> {
    for (let i = 0; i < frames; i++) { demo.frame(); await waitFrames(1); }
}

describe("open world", () => {
    it("switches raster, hybrid and path tracing at run time and keeps rendering", async () => {
        const { renderer, demo } = makeDemo();
        await run(demo, 3);
        const seen: string[] = [];
        for (const mode of ["raster", "hybrid", "pt", "raster", "pt", "hybrid"] as const) {
            expect(demo.setMode(mode)).toBe(true);
            await run(demo, 3);
            seen.push(renderer.mode);
        }
        expect(seen).toEqual(["raster", "hybrid", "pt", "raster", "pt", "hybrid"]);
        expect(demo.lastModeError).toBe("");
        demo.dispose();
        renderer.dispose();
    });

    it("blends weather: clouds, rain, wet ground and light change continuously", async () => {
        const { renderer, demo } = makeDemo();
        demo.clock.speedIndex = 3;   // paused: only the weather moves
        await run(demo, 2);
        const before = demo.world.weather.state.coverage;
        const light0 = demo.world.atmosphere.sunIntensity;
        demo.setWeather("storm", 2);
        const covers: number[] = [], rain: number[] = [];
        for (let i = 0; i < 150; i++) {
            demo.update(1 / 60);
            covers.push(demo.world.weather.state.coverage);
            rain.push(demo.world.weather.state.rain);
        }
        expect(demo.world.weather.state.coverage).toBeGreaterThan(before + 0.5);
        expect(demo.world.weather.state.rain).toBeGreaterThan(0.95);
        for (let i = 1; i < covers.length; i++) {
            expect(covers[i]! >= covers[i - 1]! - 1e-9).toBe(true);
            expect(Math.abs(rain[i]! - rain[i - 1]!)).toBeLessThan(0.05);   // no jumps
        }
        expect(demo.world.atmosphere.sunIntensity).toBeLessThan(light0 * 0.5);
        expect(renderer.surfaceWeather.wetness).toBeGreaterThan(0.01);
        demo.setWeather("clear", 0);
        demo.update(1 / 60);
        expect(demo.world.weather.state.rain).toBe(0);
        demo.dispose();
        renderer.dispose();
    });

    it("moves the sun through the day: bright at noon, dark with a moon at night, and the keys drive the clock and the weather", async () => {
        const { renderer, demo } = makeDemo();
        demo.clock.speedIndex = 3;
        demo.clock.set(12.5);
        demo.update(1 / 60);
        const noon = { elevation: demo.world.atmosphere.sunElevation, sun: Math.max(...demo.world.atmosphere.sunColor()), exposure: renderer.toneMappingExposure };
        demo.clock.set(0);
        demo.update(1 / 60);
        const night = { elevation: demo.world.atmosphere.sunElevation, sun: Math.max(...demo.world.atmosphere.sunColor()), moon: demo.world.moon.intensity, exposure: renderer.toneMappingExposure };
        expect(noon.elevation).toBeGreaterThan(50);
        expect(night.elevation).toBeLessThan(-20);
        expect(noon.sun).toBeGreaterThan(2);
        expect(night.sun).toBeLessThan(0.01);
        expect(night.moon).toBeGreaterThan(0.01);
        expect(night.exposure).toBeGreaterThan(noon.exposure * 10);
        expect(demo.world.atmosphere.moonDirection).toBeDefined();
        // The actions behind the keys [ ] (hour), Q E (weather) and F (camera mode); the keys themselves are in replays/keys.json.
        demo.clock.set(10);
        demo.clock.nudge(0.25);
        expect(demo.hours).toBeCloseTo(10.25, 3);
        const w0 = demo.weatherName;
        demo.cycleWeather(1);
        expect(demo.weatherName).not.toBe(w0);
        expect(demo.touring).toBe(true);
        expect(demo.toggleTour()).toBe(false);
        expect(demo.toggleTour()).toBe(true);
        demo.dispose();
        renderer.dispose();
    });
});
