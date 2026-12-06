// All the sound of the game is made here from the synthesizer graph (nova/synth): no file is loaded. The sounds are rendered once at start-up at a low
// sample rate (the engine resamples them) and played through the 3D audio system, so panning, distance and occlusion by walls follow the scene.
import { AudioSystem, Synth } from "nova";
import type { Physics, Sound } from "nova";
import { STATIC_MASK } from "./level";

const SR = 24000;
type V3 = [number, number, number];

/** A tiny deterministic random generator for crackles (the synth's own noise has fixed seeds too). */
function lcg(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function bake(build: (s: Synth) => ReturnType<Synth["noise"]>, seconds: number, fade = 0.004): Float32Array {
    const s = new Synth(SR);
    const out = s.render(build(s), seconds);
    // never end on a click
    const n = Math.round(fade * SR);
    for (let i = 0; i < n && i < out.length; i++) out[out.length - 1 - i]! *= i / n;
    return out;
}

const thump = (s: Synth, from: number, to: number, time: number, tc: number) => s.mul(s.osc("sine", s.ramp(from, to, time)), s.decay(tc));

const RECIPES: Record<string, { seconds: number; build: (s: Synth) => ReturnType<Synth["noise"]> }> = {
    step0: { seconds: 0.22, build: (s) => s.softClip(s.mix([thump(s, 150, 55, 0.1, 0.045), 0.9], [s.mul(s.bandpass(s.noise("white", 3), 1700, 1.2), s.decay(0.012)), 0.5])) },
    step1: { seconds: 0.22, build: (s) => s.softClip(s.mix([thump(s, 135, 50, 0.1, 0.05), 0.9], [s.mul(s.bandpass(s.noise("white", 7), 1400, 1.1), s.decay(0.014)), 0.55])) },
    step2: { seconds: 0.22, build: (s) => s.softClip(s.mix([thump(s, 160, 60, 0.09, 0.04), 0.85], [s.mul(s.bandpass(s.noise("white", 11), 2100, 1.4), s.decay(0.011)), 0.45])) },
    stepHeavy: { seconds: 0.4, build: (s) => s.softClip(s.mix([thump(s, 90, 34, 0.18, 0.09), 1.3], [s.mul(s.lowpass(s.noise("white", 5), 900), s.decay(0.03)), 0.7])) },
    swingLight: {
        seconds: 0.32,
        build: (s) => s.mul(s.bandpass(s.noise("pink", 21), s.ramp(700, 2600, 0.2), 1.6), s.mul(s.adsr({ attack: 0.07, decay: 0.12, sustain: 0.1, release: 0.12, hold: 0.19 }), 4)),
    },
    swingHeavy: {
        seconds: 0.62,
        build: (s) => s.mul(s.mix([s.bandpass(s.noise("pink", 22), s.ramp(260, 1500, 0.4), 1.2), 3], [s.mul(s.osc("sine", s.ramp(110, 55, 0.5)), s.adsr({ attack: 0.2, decay: 0.2, sustain: 0.2, release: 0.2, hold: 0.4 })), 0.5]),
            s.adsr({ attack: 0.18, decay: 0.2, sustain: 0.3, release: 0.22, hold: 0.4 })),
    },
    hit: {
        seconds: 0.4,
        build: (s) => s.softClip(s.mix([thump(s, 220, 60, 0.12, 0.07), 1.4], [s.mul(s.bandpass(s.noise("white", 31), 1200, 0.9), s.decay(0.03)), 1.2], [s.mul(s.highpass(s.noise("white", 32), 4000), s.decay(0.008)), 0.5]), 1.3),
    },
    hitHeavy: {
        seconds: 0.8,
        build: (s) => s.softClip(s.mix([thump(s, 150, 38, 0.3, 0.16), 2.1], [s.mul(s.lowpass(s.noise("white", 33), 1800), s.decay(0.05)), 1.8], [s.mul(s.highpass(s.noise("white", 34), 3500), s.decay(0.012)), 0.7],
            [s.mul(s.lowpass(s.noise("brown", 35), 300), s.decay(0.22)), 2]), 1.4),
    },
    clang: {
        seconds: 0.9,
        build: (s) => s.softClip(s.mix(...[1, 2.32, 3.9, 5.7, 8.3].map((r, i) => [s.mul(s.osc("sine", 780 * r), s.decay(0.5 / (1 + i * 0.8))), 0.5 / (1 + i * 0.5)] as [ReturnType<Synth["noise"]>, number]),
            [s.mul(s.highpass(s.noise("white", 36), 3000), s.decay(0.01)), 0.5]), 1.2),
    },
    breakCrate: {
        seconds: 0.9,
        build: (s) => {
            const rnd = lcg(41);
            const cracks = [0, 0.04, 0.09, 0.13, 0.2, 0.28, 0.4].map((t) => [s.mul(s.bandpass(s.noise("white", 40 + Math.round(rnd() * 90)), 500 + rnd() * 1500, 1.4), s.decay(0.035 + rnd() * 0.03, t)), 1.2] as [ReturnType<Synth["noise"]>, number]);
            return s.softClip(s.mix(...cracks, [thump(s, 140, 60, 0.1, 0.06), 0.9]), 1.2);
        },
    },
    breakStone: {
        seconds: 1.5,
        build: (s) => {
            const rnd = lcg(43);
            const rubble = [0.02, 0.1, 0.17, 0.3, 0.42, 0.6, 0.8].map((t) => [s.mul(s.bandpass(s.noise("white", 60 + Math.round(rnd() * 90)), 250 + rnd() * 900, 1.1), s.decay(0.05 + rnd() * 0.05, t)), 1.4] as [ReturnType<Synth["noise"]>, number]);
            return s.softClip(s.mix(...rubble, [s.mul(s.lowpass(s.noise("brown", 44), 400), s.decay(0.35)), 3], [thump(s, 100, 30, 0.4, 0.2), 1.8], [s.mul(s.highpass(s.noise("white", 45), 3000), s.decay(0.02)), 0.6]), 1.3);
        },
    },
    roll: {
        seconds: 0.5,
        build: (s) => s.mul(s.bandpass(s.noise("pink", 50), s.ramp(500, 900, 0.4), 0.8), s.mul(s.adsr({ attack: 0.1, decay: 0.1, sustain: 0.5, release: 0.2, hold: 0.25 }), 2.2)),
    },
    boltFire: {
        seconds: 0.4,
        build: (s) => s.softClip(s.mul(s.mix([s.osc("square", s.ramp(2200, 240, 0.28)), 0.4], [s.osc("saw", s.ramp(1100, 120, 0.28)), 0.3], [s.noise("white", 51), 0.05]), s.decay(0.11)), 1.2),
    },
    boltCharge: {
        seconds: 0.7,
        build: (s) => s.mul(s.osc("triangle", s.ramp(300, 1500, 0.65)), s.mul(s.adsr({ attack: 0.5, decay: 0.1, sustain: 0.3, release: 0.1, hold: 0.6 }), 0.28)),
    },
    boltHit: {
        seconds: 0.35,
        build: (s) => s.softClip(s.mix([s.mul(s.bandpass(s.noise("white", 52), 1600, 0.8), s.decay(0.05)), 1.5], [thump(s, 200, 70, 0.1, 0.06), 1]), 1.2),
    },
    death: {
        seconds: 1.0,
        build: (s) => s.softClip(s.mix([s.mul(s.lowpass(s.noise("brown", 53), s.ramp(1400, 120, 0.9)), s.decay(0.4)), 3], [thump(s, 180, 40, 0.6, 0.25), 1.5]), 1.2),
    },
    blast: {
        seconds: 1.4,
        build: (s) => s.softClip(s.mix([s.mul(s.lowpass(s.noise("brown", 54), s.ramp(1500, 100, 1.1), 0.8), s.decay(0.4)), 3.5], [thump(s, 120, 28, 0.5, 0.22), 2], [s.mul(s.highpass(s.noise("white", 55), 2500), s.decay(0.03)), 0.8]), 1.3),
    },
    hurt: {
        seconds: 0.45,
        build: (s) => s.softClip(s.mul(s.lowpass(s.mix([s.osc("saw", s.ramp(260, 130, 0.35)), 0.6], [s.noise("white", 56), 0.1]), s.ramp(1800, 500, 0.35), 1.4), s.mul(s.adsr({ attack: 0.01, decay: 0.12, sustain: 0.6, release: 0.2, hold: 0.2 }), 1.4)), 1.2),
    },
    yell: {
        seconds: 0.4,
        build: (s) => s.softClip(s.mul(s.lowpass(s.mix([s.osc("saw", s.ramp(150, 210, 0.15)), 0.5], [s.noise("pink", 57), 0.15]), s.ramp(900, 1900, 0.2), 1.2), s.mul(s.adsr({ attack: 0.04, decay: 0.1, sustain: 0.5, release: 0.15, hold: 0.2 }), 1.1)), 1.1),
    },
    lock: { seconds: 0.14, build: (s) => s.mul(s.mix(s.osc("sine", 1320), [s.osc("sine", 1980), 0.4]), s.mul(s.decay(0.035), 0.5)) },
    ui: { seconds: 0.12, build: (s) => s.mul(s.osc("triangle", 880), s.mul(s.decay(0.03), 0.4)) },
    victory: {
        seconds: 2.4,
        build: (s) => s.mul(s.mix(...[523, 659, 784, 1046].map((f, i) => [s.mul(s.osc("sine", f), s.decay(0.6, i * 0.18)), 0.25] as [ReturnType<Synth["noise"]>, number])), 1),
    },
    defeat: {
        seconds: 2.0,
        build: (s) => s.mul(s.mix(...[220, 207, 165].map((f, i) => [s.mul(s.osc("triangle", f), s.decay(0.7, i * 0.3)), 0.3] as [ReturnType<Synth["noise"]>, number])), 1),
    },
};

/** Looping beds. They are built so the end meets the start (every slow modulation has a whole number of cycles in the length). */
function wind(): Float32Array {
    return bake((s) => {
        const sweep = s.add(420, s.mul(s.osc("sine", 1 / 8), 220));
        const gust = s.add(0.55, s.mul(s.osc("sine", 1 / 4), 0.35));
        return s.mul(s.mul(s.bandpass(s.noise("pink", 61), sweep, 1.3), gust), 1.6);
    }, 8, 0.02);
}

function fire(seed: number): Float32Array {
    return bake((s) => {
        const rnd = lcg(seed);
        let amp = 0;
        const pops = s.custom(() => {
            if (rnd() < 0.0016) amp = 0.4 + rnd() * 0.9;
            amp *= 0.9985;
            return amp * (rnd() * 2 - 1);
        });
        const roar = s.mul(s.lowpass(s.noise("brown", seed + 1), 500), 0.9);
        return s.mix([s.highpass(s.lowpass(pops, 5200), 700), 0.5], [roar, 0.35]);
    }, 4, 0.02);
}

/** A slow minor-key bed: a pad, a pulse on the low drum and a bell that wanders along the pentatonic scale. 16 seconds at 75 beats per minute (20 beats). */
function music(): Float32Array {
    return bake((s) => {
        const period = 16;
        const lfo = (div: number) => s.osc("sine", div / period);
        const pad = [55, 82.4, 110, 130.8, 164.8].map((f, i) => s.mul(s.osc(i % 2 ? "triangle" : "sine", f * (1 + 0.002 * i)), s.add(0.5, s.mul(lfo(1 + (i % 3)), 0.3))));
        const padMix = s.lowpass(s.mix(...pad.map((p) => [p, 0.09] as [ReturnType<Synth["noise"]>, number])), s.add(700, s.mul(lfo(2), 300)));
        const beat = 0.8;
        const drum = s.custom(() => {
            const t = s.time, b = t % beat, bi = Math.floor(t / beat);
            const accent = bi % 4 === 0 ? 1 : bi % 2 === 0 ? 0.55 : 0;
            if (accent === 0) return 0;
            const f = 70 - 28 * Math.min(1, b / 0.12);
            return Math.sin(2 * Math.PI * f * b) * Math.exp(-b / 0.12) * accent * 0.6;
        });
        const scale = [220, 261.6, 293.7, 329.6, 392, 440, 523.3];
        const line = [0, 2, 4, 2, 3, 1, 0, -1, 0, 4, 5, 4, 3, 2, 1, 0, 2, 3, 1, -1];
        const melodyFreq = s.custom(() => { const i = Math.floor(s.time / beat) % line.length; const n = line[i]!; return n < 0 ? 0 : scale[n]! * 0.5; });
        const note = s.custom(() => { const b = s.time % beat; const i = Math.floor(s.time / beat) % line.length; return line[i]! < 0 ? 0 : Math.exp(-b / 0.35) * (1 - Math.exp(-b / 0.004)); });
        const melody = s.mul(s.mix(s.osc("sine", melodyFreq), [s.osc("sine", s.mul(melodyFreq, 2.76)), 0.15]), s.mul(note, 0.22));
        return s.reverb(s.softClip(s.mix(padMix, [drum, 0.8], melody), 1), 2.2, 0.35);
    }, 16, 0.05);
}

export class SoundBank {
    readonly audio: AudioSystem;
    private readonly sounds = new Map<string, Sound>();
    private stepCounter = 0;
    private loops: Array<{ position: V3; source: ReturnType<AudioSystem["play"]> }> = [];

    constructor(physics: Physics) {
        this.audio = new AudioSystem({ physics, occlusionMask: STATIC_MASK });
        for (const [name, r] of Object.entries(RECIPES)) this.sounds.set(name, this.audio.createSound(bake(r.build, r.seconds), SR, 1, name));
        this.sounds.set("wind", this.audio.createSound(wind(), SR, 1, "wind"));
        this.sounds.set("fire0", this.audio.createSound(fire(71), SR, 1, "fire0"));
        this.sounds.set("fire1", this.audio.createSound(fire(83), SR, 1, "fire1"));
        this.sounds.set("music", this.audio.createSound(music(), SR, 1, "music"));
    }

    play(name: string, position?: V3, volume = 1, pitch = 1, range = 40): void {
        const sound = this.sounds.get(name);
        if (!sound) return;
        this.audio.play(sound, { volume, pitch, ...(position ? { position, minDistance: 2.5, maxDistance: range } : {}), name });
    }

    /** A step: three variants in turn, and a little change of pitch. */
    step(position: V3, kind: string, volume = 1): void {
        const heavy = kind === "brute";
        const n = this.stepCounter++;
        this.play(heavy ? "stepHeavy" : `step${n % 3}`, position, volume * (heavy ? 0.9 : 0.75), (kind === "hero" ? 1 : 0.9) * (0.94 + (n % 5) * 0.03), 30);
    }

    /** Starts the music, the wind and the crackle of the braziers. */
    startAmbience(braziers: V3[]): void {
        const bed = (name: string, volume: number, position?: V3): void => {
            const sound = this.sounds.get(name)!;
            const source = this.audio.play(sound, { loop: true, volume, ...(position ? { position, minDistance: 3, maxDistance: 26, rolloff: 1.4 } : {}), name });
            if (position) this.loops.push({ position, source });
        };
        bed("music", 0.34);
        bed("wind", 0.28);
        braziers.forEach((p, i) => bed(`fire${i % 2}`, 0.5, [p[0], 1.4, p[2]]));
    }

    update(): void { this.audio.update(); }
}
