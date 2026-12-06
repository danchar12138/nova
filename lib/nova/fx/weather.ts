// Day-night cycle and weather (PLAN 12.15, P12). A Weather controller owns the sun (time of day through the Atmosphere), the cloud layer, the fog, rain
// and snow particles, and the wetness / snow cover of every surface (`renderer.surfaceWeather`, applied in the material shading of the raster,
// hybrid and path tracing modes). `transitionTo()` blends every number smoothly, so sunny -> rain is a continuous change of cloud cover, light,
// fog, precipitation and wetness. Call `update(dt, camera)` once per frame before rendering.
import type { Atmosphere } from "../render/atmosphere";
import type { Renderer } from "../render/renderer";
import type { Camera } from "../scene/camera";
import type { DirectionalLight } from "../scene/light";
import { VolumetricClouds } from "./clouds";
import { ParticleSystem } from "./particles";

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

/**
 * Built-in weather types for {@link Weather.setWeather} and {@link Weather.transitionTo}.
 *
 * @example
 * const names = Object.keys(WEATHER_PRESETS);                 // clear, partly, overcast, rain, storm, snow, fog
 * weather.setWeather({ ...WEATHER_PRESETS.rain, rain: 1 });   // a preset with one number changed
 */
export const WEATHER_PRESETS = {
    clear: { coverage: 0.18, cloudType: 0.85, darkening: 0, rain: 0, snow: 0, wind: 4, sunlight: 1, turbidity: 1, fog: 0.00005 },
    partly: { coverage: 0.5, cloudType: 0.8, darkening: 0.05, rain: 0, snow: 0, wind: 7, sunlight: 0.9, turbidity: 1.3, fog: 0.00008 },
    overcast: { coverage: 0.92, cloudType: 0.3, darkening: 0.35, rain: 0, snow: 0, wind: 8, sunlight: 0.4, turbidity: 2.5, fog: 0.0002 },
    rain: { coverage: 1, cloudType: 0.3, darkening: 0.75, rain: 0.7, snow: 0, wind: 12, sunlight: 0.22, turbidity: 3.5, fog: 0.0012 },
    storm: { coverage: 1, cloudType: 0.5, darkening: 1, rain: 1, snow: 0, wind: 20, sunlight: 0.12, turbidity: 5, fog: 0.002 },
    snow: { coverage: 0.95, cloudType: 0.25, darkening: 0.25, rain: 0, snow: 0.8, wind: 3, sunlight: 0.4, turbidity: 3, fog: 0.0018 },
    fog: { coverage: 0.6, cloudType: 0.2, darkening: 0.1, rain: 0, snow: 0, wind: 2, sunlight: 0.55, turbidity: 2, fog: 0.008 },
} as const satisfies Record<string, WeatherState>;

/** Name of a built-in weather in {@link WEATHER_PRESETS}. */
export type WeatherName = keyof typeof WEATHER_PRESETS;

const KEYS = Object.keys(WEATHER_PRESETS.clear) as (keyof WeatherState)[];

/** Options of a {@link Weather}. */
export interface WeatherOptions {
    /** The sky; the sun time of day and the haze are driven through it. */
    atmosphere: Atmosphere;
    /** Light that follows the sun (also set on `atmosphere.sun`). */
    sun?: DirectionalLight;
    /** Cloud layer to drive; created and added to `renderer.effects` when omitted. */
    clouds?: VolumetricClouds | null;
    /** Make rain and snow particles (default true). */
    precipitation?: boolean;
    /** Height of the ground plane for precipitation, meters; null uses the depth buffer only. Default 0. */
    groundHeight?: number | null;
    /** Local solar hour at the start (default 12) and how many real seconds a day takes (0 = the time stands still). */
    timeOfDay?: number;
    dayDuration?: number;
    /** Latitude, degrees (the path of the sun); default 45. */
    latitude?: number;
    dayOfYear?: number;
    /** Keep the exposure matched to the light (sun elevation and cloud cover). Default true; turn it off when you drive the exposure. */
    autoExposure?: boolean;
}

const smooth = (t: number): number => t * t * (3 - 2 * t);

/**
 * Day-night and weather controller.
 *
 * @example
 * const weather = new Weather(renderer, { atmosphere, sun, timeOfDay: 9, dayDuration: 600 });
 * weather.setWeather("clear");
 * onFrame(() => { weather.update(time.delta, camera); renderer.render(scene, camera); });
 * weather.transitionTo("rain", 30);   // clouds roll in, the light dims, rain starts, the ground gets wet
 */
export class Weather {
    readonly renderer: Renderer;
    readonly atmosphere: Atmosphere;
    readonly clouds: VolumetricClouds;
    /** Rain, rain splashes and snow (null when `precipitation: false`). */
    readonly rainParticles: ParticleSystem | null = null;
    readonly splashParticles: ParticleSystem | null = null;
    readonly snowParticles: ParticleSystem | null = null;
    /** The current blended numbers (read-only for the user; use setWeather / transitionTo). */
    readonly state: WeatherState = { ...WEATHER_PRESETS.clear };
    /** Local solar hour 0..24 and seconds per day (0 = fixed time). */
    timeOfDay: number;
    dayDuration: number;
    latitude: number;
    dayOfYear: number;
    groundHeight: number | null;
    autoExposure: boolean;
    /** How fast surfaces get wet / dry / snowy / melt, 1/s toward the target. */
    wetRate = 0.2;
    dryRate = 0.015;
    snowRate = 0.05;
    meltRate = 0.01;
    /** Wind direction (x, z). */
    windDirection: [number, number] = [1, 0.3];
    /** The sun light intensity (`atmosphere.sunIntensity`) of clear weather at the start; the controller scales it by the cloud cover. */
    readonly baseSunIntensity: number;
    private from: WeatherState = { ...this.state };
    private to: WeatherState = { ...this.state };
    private progress = 1;
    private duration = 0;
    private fogEnabledByUs = false;

    constructor(renderer: Renderer, options: WeatherOptions) {
        this.renderer = renderer;
        this.atmosphere = options.atmosphere;
        if (options.sun) this.atmosphere.sun = options.sun;
        this.timeOfDay = options.timeOfDay ?? 12;
        this.dayDuration = options.dayDuration ?? 0;
        this.latitude = options.latitude ?? 45;
        this.dayOfYear = options.dayOfYear ?? 172;
        this.groundHeight = options.groundHeight === undefined ? 0 : options.groundHeight;
        this.autoExposure = options.autoExposure ?? true;
        this.baseSunIntensity = this.atmosphere.sunIntensity;
        this.clouds = options.clouds ?? (renderer.effects.get<VolumetricClouds>("clouds") ?? renderer.effects.add(new VolumetricClouds(), renderer.effects.get("fog") ? "fog" : undefined));
        if (options.precipitation ?? true) {
            this.rainParticles = renderer.effects.add(new ParticleSystem({
                name: "weather-rain", capacity: 40000, rate: 0, shape: "box", size: [22, 0.5, 22], direction: [0, -1, 0], spread: 1.5, speed: [13, 16], lifetime: [1.5, 1.9],
                sizeStart: 0.045, sizeEnd: 0.045, colorStart: [0.7, 0.78, 0.9, 0.3], colorEnd: [0.7, 0.78, 0.9, 0.3], gravity: [0, 0, 0], streak: 0.05, lit: true,
                wind: { velocity: [0, -15, 0], weight: 4 }, softDistance: 0.05, maxRadius: 3, fadeIn: 0.01,
                collision: { kill: true, depth: 0.8, ground: this.groundHeight ?? undefined },
            }));
            this.splashParticles = renderer.effects.add(new ParticleSystem({
                name: "weather-splash", capacity: 12000, rate: 0, shape: "disc", size: [18, 0, 0], direction: [0, 1, 0], spread: 0, speed: [0, 0], lifetime: [0.18, 0.3],
                sizeStart: 0.03, sizeEnd: 0.22, colorStart: [0.6, 0.66, 0.74, 0.16], colorEnd: [0.6, 0.66, 0.74, 0], gravity: [0, 0, 0], lit: true, softDistance: 0.05, maxRadius: 6,
            }));
            this.snowParticles = renderer.effects.add(new ParticleSystem({
                name: "weather-snow", capacity: 60000, rate: 0, shape: "box", size: [18, 0.5, 18], direction: [0, -1, 0], spread: 20, speed: [0.5, 1.2], lifetime: [8, 11],
                sizeStart: 0.035, sizeEnd: 0.035, colorStart: [0.9, 0.93, 1, 0.55], colorEnd: [0.9, 0.93, 1, 0.55], gravity: [0, 0, 0], lit: true,
                turbulence: { strength: 0.8, scale: 0.35, speed: 0.4 }, wind: { velocity: [0, -0.9, 0], weight: 1.5 }, softDistance: 0.05, maxRadius: 3, fadeIn: 0.02,
                collision: { kill: true, depth: 0.5, ground: this.groundHeight ?? undefined },
            }));
        }
        this.apply(0);
    }

    /** Sets a weather type at once. */
    setWeather(weather: WeatherName | WeatherState): this {
        const target = typeof weather === "string" ? WEATHER_PRESETS[weather] : weather;
        for (const k of KEYS) this.state[k] = target[k];
        this.to = { ...target };
        this.from = { ...target };
        this.progress = 1;
        return this;
    }

    /** Blends to a weather type over `seconds` (smooth ease in and out). */
    transitionTo(weather: WeatherName | WeatherState, seconds: number): this {
        const target = typeof weather === "string" ? WEATHER_PRESETS[weather] : weather;
        if (seconds <= 0) return this.setWeather(weather);
        this.from = { ...this.state };
        this.to = { ...target };
        this.progress = 0;
        this.duration = seconds;
        return this;
    }

    /** Whether a transition is running. */
    get transitioning(): boolean { return this.progress < 1; }

    /** Advances time, the transition, the surface wetness and the effects. */
    update(dt: number, camera?: Camera): void {
        dt = Math.min(Math.max(dt, 0), 0.25);
        if (this.progress < 1) {
            this.progress = Math.min(1, this.progress + dt / this.duration);
            const k = smooth(this.progress);
            for (const key of KEYS) this.state[key] = this.from[key] + (this.to[key] - this.from[key]) * k;
        }
        if (this.dayDuration > 0) this.timeOfDay = (this.timeOfDay + (dt * 24) / this.dayDuration) % 24;
        // Surfaces: wetness follows the rain (and stays after it stops), snow settles while it snows and melts slowly.
        const w = this.renderer.surfaceWeather;
        const wetTarget = Math.min(1, this.state.rain * 1.25);
        w.wetness += (wetTarget - w.wetness) * (1 - Math.exp(-(wetTarget > w.wetness ? this.wetRate : this.dryRate) * dt));
        const snowTarget = this.state.snow > 0.02 ? Math.min(1, this.state.snow * 1.2) : 0;
        w.snow += (snowTarget - w.snow) * (1 - Math.exp(-(snowTarget > w.snow ? this.snowRate : this.meltRate) * dt));
        if (w.snow > 0.05) w.wetness *= 1 - 0.5 * w.snow * Math.min(1, dt * 2);
        w.rain = this.state.rain;
        this.apply(dt, camera);
    }

    /** Pushes the state to the sky, the clouds, the fog and the particle emitters. */
    private apply(dt: number, camera?: Camera): void {
        const s = this.state;
        const a = this.atmosphere;
        a.setTimeOfDay(this.timeOfDay, { latitude: this.latitude, dayOfYear: this.dayOfYear });
        a.turbidity = s.turbidity;
        a.sunIntensity = this.baseSunIntensity * s.sunlight;
        const c = this.clouds;
        c.coverage = s.coverage;
        c.type = s.cloudType;
        c.darkening = s.darkening;
        c.windSpeed = s.wind * 1.2;
        c.windDirection = this.windDirection;
        if (this.autoExposure) this.renderer.toneMappingExposure = a.suggestedExposure() * Math.pow(Math.max(s.sunlight, 0.05), -0.75);
        const fog = this.renderer.fog;
        if (s.fog > 0.00006) {
            fog.enabled = true;
            this.fogEnabledByUs = true;
            fog.density = s.fog;
            fog.heightFalloff = 0.004 + 0.01 * (1 - Math.min(1, s.fog * 300));
            fog.albedo = [0.8 - 0.15 * s.darkening, 0.83 - 0.15 * s.darkening, 0.88 - 0.1 * s.darkening];
        } else if (this.fogEnabledByUs) {
            fog.enabled = false;
            this.fogEnabledByUs = false;
        }
        const cam = camera?.position ?? { x: 0, y: 0, z: 0 };
        const ground = this.groundHeight ?? 0;
        const [wx, wz] = this.windDirection;
        const wl = Math.hypot(wx, wz) || 1;
        const drift = Math.min(s.wind * 0.45, 8);
        if (this.rainParticles) {
            const r = this.rainParticles;
            r.position = [cam.x, cam.y + 14, cam.z];
            r.rate = s.rain * 7000;
            r.wind.velocity = [(wx / wl) * drift, -15, (wz / wl) * drift];
            r.speed = [13, 16];
            r.brightness = 1;
            const sp = this.splashParticles!;
            sp.position = [cam.x, ground + 0.03, cam.z];
            sp.rate = s.rain * 2600;
            const sn = this.snowParticles!;
            sn.position = [cam.x, cam.y + 8, cam.z];
            sn.rate = s.snow * 3500;
            sn.wind.velocity = [(wx / wl) * drift * 0.4, -0.9, (wz / wl) * drift * 0.4];
            sn.size = [18, 0.5, 18];
        }
        void dt;
    }

    /** Removes the effects the controller created. */
    dispose(): void {
        for (const p of [this.rainParticles, this.splashParticles, this.snowParticles]) if (p) this.renderer.effects.remove(p.name);
    }
}
