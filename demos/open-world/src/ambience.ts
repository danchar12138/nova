// Ambient sound of the island, synthesized from noise at start (no sound files): wind, surf, rain and thunder. The loops are crossfaded so
// they have no seam; the mix follows the weather, the height of the camera and its distance from the sea. Silent (but running) without a sound card.
import type { AudioSource, AudioSystem, Sound } from "nova";

const RATE = 24000;

function lowpass(x: Float32Array, cutoff: number): Float32Array {
    const a = 1 - Math.exp((-2 * Math.PI * cutoff) / RATE);
    const y = new Float32Array(x.length);
    let s = 0;
    for (let i = 0; i < x.length; i++) { s += a * (x[i]! - s); y[i] = s; }
    return y;
}

function noise(n: number, seed: number): Float32Array {
    const out = new Float32Array(n);
    let s = seed >>> 0;
    for (let i = 0; i < n; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        out[i] = (s / 2147483648 - 1);
    }
    return out;
}

/** Makes a seamless loop of `loopLength` samples out of `loopLength + fade` samples: the end fades into the beginning. */
function loopify(x: Float32Array, fade: number): Float32Array {
    const len = x.length - fade;
    const out = x.slice(0, len);
    for (let i = 0; i < fade; i++) {
        const t = i / fade;
        // Equal power crossfade of uncorrelated noise: the head fades in over the tail that fades out.
        out[i] = x[i]! * Math.sin(t * Math.PI / 2) + x[len + i]! * Math.cos(t * Math.PI / 2);
    }
    return out;
}

function normalize(x: Float32Array, peak: number): Float32Array {
    let m = 1e-9;
    for (const v of x) m = Math.max(m, Math.abs(v));
    const g = peak / m;
    for (let i = 0; i < x.length; i++) x[i] = x[i]! * g;
    return x;
}

/** Wind: rumble plus a gusty hiss, the gusts are whole cycles of the loop. */
export function synthWind(seconds = 10): Float32Array {
    const fade = RATE, n = seconds * RATE + fade;
    const rumble = lowpass(lowpass(noise(n, 11), 260), 260);
    const hiss = noise(n, 23);
    const hissLow = lowpass(hiss, 1500);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const t = i / RATE;
        const gust = 0.5 + 0.28 * Math.sin((2 * Math.PI * t) / seconds * 1) + 0.22 * Math.sin((2 * Math.PI * t) / seconds * 3 + 1.3);
        out[i] = rumble[i]! * 5 * gust + (hiss[i]! - hissLow[i]!) * 0.35 * gust * gust;
    }
    return normalize(loopify(out, fade), 0.8);
}

/** Surf: swells of filtered noise that rise and break, then pull back. */
export function synthSurf(seconds = 12): Float32Array {
    const fade = RATE, n = seconds * RATE + fade;
    const base = noise(n, 41);
    const out = new Float32Array(n);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < n; i++) {
        const t = i / RATE;
        const phase = ((t / seconds) * 2 + 0.15) % 1;   // two swells per loop
        const swell = Math.pow(Math.sin(Math.PI * phase), 2.2);
        const cutoff = 220 + 1900 * swell;
        const a = 1 - Math.exp((-2 * Math.PI * cutoff) / RATE);
        s1 += a * (base[i]! - s1);
        s2 += a * (s1 - s2);
        out[i] = s2 * (0.12 + swell * 1.6);
    }
    return normalize(loopify(out, fade), 0.8);
}

/** Rain: a bright hiss with a rattle of drops. */
export function synthRain(seconds = 6): Float32Array {
    const fade = RATE / 2, n = seconds * RATE + fade;
    const w = noise(n, 77);
    const lo = lowpass(w, 2500);
    const out = new Float32Array(n);
    let drop = 0, s = 12345;
    for (let i = 0; i < n; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        if ((s >>> 8) % 700 === 0) drop = 0.7 + 0.3 * ((s & 255) / 255);
        drop *= 0.9;
        out[i] = (w[i]! - lo[i]!) * 0.5 + drop * w[(i * 7) % n]! * 0.8;
    }
    return normalize(loopify(out, fade), 0.8);
}

/** Thunder: a crack that rolls and fades. */
export function synthThunder(seed: number, seconds = 7): Float32Array {
    const n = seconds * RATE;
    const base = lowpass(lowpass(noise(n, seed), 190), 120);
    const out = new Float32Array(n);
    let s = seed * 7919;
    const rolls: Array<[number, number, number]> = [[0, 1, 0.5]];
    for (let k = 0; k < 6; k++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        rolls.push([0.3 + (s / 4294967296) * 3.2, 0.25 + ((s >>> 8) & 255) / 255 * 0.5, 0.5 + ((s >>> 16) & 255) / 255 * 0.8]);
    }
    for (let i = 0; i < n; i++) {
        const t = i / RATE;
        let e = 0;
        for (const [at, amp, decay] of rolls) {
            const dt = t - at;
            if (dt >= 0) e += amp * Math.min(1, dt / 0.04) * Math.exp(-dt / decay);
        }
        out[i] = base[i]! * e * 12;
    }
    return normalize(out, 0.9);
}

/** What the mixer needs of the world each frame. */
export interface AmbienceInputs {
    /** Wind speed, m/s. */
    wind: number;
    rain: number;
    snow: number;
    /** 0 inland .. 1 over the sea or on the beach. */
    sea: number;
    /** Height above the ground, meters. */
    height: number;
}

export class Ambience {
    private readonly wind: AudioSource;
    private readonly surf: AudioSource;
    private readonly rain: AudioSource;
    private readonly thunders: Sound[];
    private level = { wind: 0, surf: 0, rain: 0 };
    private pending: number[] = [];
    private clock = 0;
    private thunderCount = 0;
    /** The volume the mixer gives each layer right now (for tests and the log). */
    get volumes(): { wind: number; surf: number; rain: number } { return { ...this.level }; }

    constructor(private readonly audio: AudioSystem) {
        const make = (samples: Float32Array, name: string): Sound => audio.createSound(samples, RATE, 1, name);
        this.wind = audio.play(make(synthWind(), "wind"), { loop: true, volume: 0, name: "wind" });
        this.surf = audio.play(make(synthSurf(), "surf"), { loop: true, volume: 0, name: "surf" });
        this.rain = audio.play(make(synthRain(), "rain"), { loop: true, volume: 0, name: "rain" });
        this.thunders = [synthThunder(3), synthThunder(5), synthThunder(9)].map((s, i) => make(s, `thunder ${i}`));
        audio.volume = 0.8;
    }

    /** A strike: the thunder arrives after `delay` seconds (the sound is slower than the light). */
    thunder(delay: number): void {
        this.pending.push(this.clock + delay);
    }

    update(dt: number, v: AmbienceInputs): void {
        this.clock += dt;
        const k = 1 - Math.exp(-dt * 2.5);
        const high = Math.min(1, v.height / 400);
        const targets = {
            wind: Math.min(1, 0.08 + (v.wind / 20) * 0.75 + high * 0.15) * 0.8,
            surf: v.sea * (1 - high * 0.8) * (0.45 + 0.5 * Math.min(1, v.wind / 16)),
            rain: Math.min(1, v.rain * 1.2) * 0.75,
        };
        for (const key of ["wind", "surf", "rain"] as const) {
            this.level[key] += (targets[key] - this.level[key]) * k;
            this[key].volume = this.level[key];
        }
        this.wind.pitch = 0.85 + 0.3 * Math.min(1, v.wind / 20);
        while (this.pending.length && this.pending[0]! <= this.clock) {
            this.pending.shift();
            this.audio.play(this.thunders[this.thunderCount++ % this.thunders.length]!, { volume: 0.9, name: "thunder" });
        }
        this.audio.update();
    }
}
