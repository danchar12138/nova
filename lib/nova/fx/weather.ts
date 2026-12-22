/** The numbers a weather type consists of. */
export interface WeatherState {
    /** Cloud cover 0..1 and cloud type 0 (flat) .. 1 (towering). */
    coverage: number;
    cloudType: number;
    /** Darkening of the cloud base: 0 white .. 1 storm grey. */
    darkening: number;
    /** Precipitation intensity 0..1 (rain / snow). */
    rain: number;
    snow: number;
    /** Wind speed, m/s. */
    wind: number;
    /** Fraction of the sun's light that gets through the clouds (1 clear, 0.1 storm). */
    sunlight: number;
    /** Haze (Atmosphere.turbidity). */
    turbidity: number;
    /** Extinction of the exponential height fog, 1/m. */
    fog: number;
}

/** Smooth transitions between explicit numeric states, without changing any renderer settings. */
export class Weather {
    readonly state: WeatherState;
    private from: WeatherState;
    private to: WeatherState;
    private progress = 1;
    private duration = 0;
    constructor(initial: WeatherState) {
        this.state = { ...initial };
        this.from = this.to = this.state;
    }
    /** Blend from the current state over the given seconds; zero applies immediately. */
    transitionTo(target: WeatherState, seconds: number): void {
        if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError("invalid weather duration");
        this.from = { ...this.state };
        this.to = { ...target };
        this.duration = seconds;
        this.progress = seconds ? 0 : 1;
        if (!seconds) Object.assign(this.state, this.to);
    }
    get transitioning(): boolean { return this.progress < 1; }
    /** Advance by dt seconds. Bind state to effects in project code. */
    update(dt: number): void {
        if (!this.transitioning || !(dt > 0)) return;
        const t = this.progress = Math.min(1, this.progress + dt / this.duration);
        const k = t * t * (3 - 2 * t);
        for (const key of Object.keys(this.state) as (keyof WeatherState)[]) {
            this.state[key] = t === 1 ? this.to[key] : this.from[key] + (this.to[key] - this.from[key]) * k;
        }
    }
}
