// Pure state of the open world demo: the clock of the day, the weather list, the render modes and the labels shown in the HUD.
// Nothing here touches the GPU, so the tests run it directly (tests/state.test.ts).
import type { WeatherName } from "nova";

/** The three real-time render modes the demo switches between at run time (keys 1, 2, 3). */
export type DemoMode = "raster" | "hybrid" | "pt";

export const MODES: ReadonlyArray<{ key: string; mode: DemoMode; label: string; short: string }> = [
    { key: "1", mode: "raster", label: "光栅 Raster", short: "RASTER" },
    { key: "2", mode: "hybrid", label: "混合光追 Hybrid RT", short: "HYBRID" },
    { key: "3", mode: "pt", label: "路径追踪 Path Tracing", short: "PATH" },
];

/** Weather cycle (keys Q and E). The names are the engine's Weather presets. */
export const WEATHERS: ReadonlyArray<{ name: WeatherName; label: string }> = [
    { name: "clear", label: "晴" },
    { name: "partly", label: "多云" },
    { name: "overcast", label: "阴" },
    { name: "rain", label: "雨" },
    { name: "storm", label: "暴风雨" },
    { name: "snow", label: "雪" },
];

/** Seconds of a whole day at speed 1 (one hour = 30 s). */
export const DAY_SECONDS = 720;
/** Time speeds of key T: multiples of the normal speed; 0 is paused. */
export const TIME_SPEEDS: readonly number[] = [1, 8, 40, 0];

export const wrapHours = (h: number): number => ((h % 24) + 24) % 24;

/** `07:30` style clock text. */
export function formatClock(hours: number): string {
    const h = wrapHours(hours);
    const total = Math.floor(h * 60 + 1e-6);
    return `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** Name of the time of day from the sun's elevation (degrees) and whether it is before noon. */
export function phaseName(sunElevation: number, morning: boolean): string {
    if (sunElevation < -10) return "夜晚";
    if (sunElevation < -1) return morning ? "黎明" : "黄昏";
    if (sunElevation < 8) return morning ? "日出" : "日落";
    if (sunElevation < 35) return morning ? "上午" : "下午";
    return "正午";
}

/** The day: current hour, speed index and the keys that move it. */
export class DayClock {
    hours: number;
    speedIndex = 0;

    constructor(startHour = 7.2, speedIndex = 0) {
        this.hours = wrapHours(startHour);
        this.speedIndex = speedIndex;
    }

    get speed(): number { return TIME_SPEEDS[this.speedIndex]!; }
    get paused(): boolean { return this.speed === 0; }

    /** Key T: next speed (1x, 8x, 40x, paused, 1x ...). */
    cycleSpeed(): number {
        this.speedIndex = (this.speedIndex + 1) % TIME_SPEEDS.length;
        return this.speed;
    }

    /** Moves the hour by real seconds `dt` at the current speed. */
    advance(dt: number): void {
        this.hours = wrapHours(this.hours + (dt * this.speed * 24) / DAY_SECONDS);
    }

    /** Keys [ and ]: jump by hours (negative = earlier). */
    nudge(hours: number): void {
        this.hours = wrapHours(this.hours + hours);
    }

    set(hours: number): void {
        this.hours = wrapHours(hours);
    }

    /** "1x", "8x", "40x" or "暂停". */
    get speedLabel(): string { return this.paused ? "暂停" : `${this.speed}x`; }
}

/** The index of the weather list, with wrap-around. */
export class WeatherCycle {
    index: number;
    constructor(start: WeatherName = "partly") {
        const i = WEATHERS.findIndex((w) => w.name === start);
        this.index = i < 0 ? 0 : i;
    }
    get name(): WeatherName { return WEATHERS[this.index]!.name; }
    get label(): string { return WEATHERS[this.index]!.label; }
    next(): WeatherName { this.index = (this.index + 1) % WEATHERS.length; return this.name; }
    previous(): WeatherName { this.index = (this.index + WEATHERS.length - 1) % WEATHERS.length; return this.name; }
}

export const smoothstep = (a: number, b: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
};
