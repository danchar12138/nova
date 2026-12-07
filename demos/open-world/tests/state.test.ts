// Day, weather and tour logic without a window or GPU.
import { describe, expect, it } from "nova/test";
import { DAY_SECONDS, DayClock, TIME_SPEEDS, WEATHERS, WeatherCycle, formatClock, phaseName } from "../src/state";
import { TOUR_POINTS, Tour } from "../src/tour";

describe("day clock", () => {
    it("runs a whole day in DAY_SECONDS at speed 1 and wraps", () => {
        const c = new DayClock(6);
        for (let i = 0; i < 60; i++) c.advance(DAY_SECONDS / 4 / 60);
        expect(Math.abs(c.hours - 12) < 1e-6).toBe(true);
        c.nudge(13);
        expect(Math.abs(c.hours - 1) < 1e-6).toBe(true);
        c.nudge(-2);
        expect(Math.abs(c.hours - 23) < 1e-6).toBe(true);
    });

    it("T cycles 1x, 8x, 40x, paused and a paused clock stands still", () => {
        const c = new DayClock(10);
        const seen = [c.speed];
        for (let i = 0; i < TIME_SPEEDS.length - 1; i++) seen.push(c.cycleSpeed());
        expect(seen).toEqual([1, 8, 40, 0]);
        expect(c.paused).toBe(true);
        c.advance(100);
        expect(c.hours).toBe(10);
        expect(c.cycleSpeed()).toBe(1);
    });

    it("names the times of day and formats the clock", () => {
        expect(formatClock(7.5)).toBe("07:30");
        expect(formatClock(24.25)).toBe("00:15");
        expect(phaseName(-30, false)).toBe("夜晚");
        expect(phaseName(3, true)).toBe("日出");
        expect(phaseName(3, false)).toBe("日落");
        expect(phaseName(60, true)).toBe("正午");
    });
});

describe("weather cycle", () => {
    it("visits clear, partly, overcast, rain, storm, snow and wraps in both directions", () => {
        const w = new WeatherCycle("clear");
        const names = [w.name];
        for (let i = 0; i < WEATHERS.length; i++) names.push(w.next());
        expect(names).toEqual(["clear", "partly", "overcast", "rain", "storm", "snow", "clear"]);
        expect(w.previous()).toBe("snow");
    });
});

describe("tour", () => {
    it("flies a closed loop that stays above the ground", () => {
        const ground = (x: number, z: number): number => Math.max(0, 80 - Math.hypot(x, z) * 0.05 + 10 * Math.sin(x * 0.01));
        const tour = new Tour(ground);
        expect(tour.length).toBeGreaterThan(TOUR_POINTS.length * 300);
        const a = tour.poseAt(0).position, b = tour.poseAt(tour.length).position;
        expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1).toBe(true);
        let lowest = 1e9;
        for (let d = 0; d < tour.length; d += 25) {
            const p = tour.poseAt(d).position;
            lowest = Math.min(lowest, p[1] - ground(p[0], p[2]));
        }
        expect(lowest).toBeGreaterThan(5);
    });
});
