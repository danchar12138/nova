// Sound and music, all synthesized in code (no audio file): effects from nova's Synth node graph, music from a small additive
// synthesizer that writes two loops of the same length (a calm layer and a combat layer) that play together and are mixed by the
// threat level.
import { AudioSystem, Synth, type AudioSource, type Sound } from "nova";
import type { GameEvent } from "./game";

const RATE = 32000;

export type SfxName =
    | "shot" | "enemyShot" | "hit" | "kill" | "killBig" | "hurt" | "dash" | "nova" | "novaReady" | "attune" | "shard" | "pickup" | "explode" | "spawn" | "open"
    | "win" | "lose" | "click" | "start" | "tick" | "warn";

function render(build: (s: Synth) => ReturnType<Synth["osc"]>, seconds: number): Float32Array {
    const s = new Synth(RATE);
    return s.render(build(s), seconds);
}

/** Notes: frequency of a MIDI note number. */
const hz = (note: number): number => 440 * Math.pow(2, (note - 69) / 12);

function makeEffects(): Record<SfxName, Float32Array> {
    const bell = (notes: number[], gap: number, length: number, gain = 0.5): Float32Array => {
        const out = new Float32Array(Math.round(RATE * (length + gap * notes.length)));
        notes.forEach((n, i) => {
            const s = new Synth(RATE);
            const f = hz(n);
            const env = s.mul(s.decay(0.35), s.adsr({ attack: 0.004, decay: 0.2, sustain: 0.5, release: 0.4, hold: 0.5 }));
            const tone = s.mix([s.osc("sine", f), 0.6], [s.osc("sine", f * 2.01), 0.25], [s.osc("sine", f * 3.99), 0.12], [s.osc("triangle", f * 0.5), 0.2]);
            const part = s.render(s.mul(tone, env), length);
            const o = Math.round(i * gap * RATE);
            for (let k = 0; k < part.length && o + k < out.length; k++) out[o + k]! += part[k]! * gain;
        });
        return out;
    };
    return {
        shot: render((s) => s.mul(s.mix([s.osc("saw", s.ramp(1500, 260, 0.1)), 0.4], [s.osc("square", s.ramp(750, 130, 0.1)), 0.3], [s.noise("white", 3), 0.12]), s.mul(s.decay(0.035), 0.55)), 0.14),
        enemyShot: render((s) => s.mul(s.mix([s.osc("square", s.ramp(320, 140, 0.18)), 0.4], [s.osc("sine", s.ramp(160, 70, 0.18)), 0.5]), s.mul(s.decay(0.08), 0.6)), 0.25),
        hit: render((s) => s.mul(s.bandpass(s.noise("white", 5), 2400, 1.5), s.mul(s.decay(0.018), 2.2)), 0.07),
        kill: render((s) => s.mul(s.mix([s.osc("sine", s.ramp(620, 90, 0.2)), 0.7], [s.bandpass(s.noise("white", 9), 900, 0.8), 0.5]), s.mul(s.decay(0.07), 0.7)), 0.28),
        killBig: render((s) => s.mul(s.mix([s.osc("sine", s.ramp(200, 38, 0.5)), 0.9], [s.lowpass(s.noise("brown", 4), 500), 1.2], [s.osc("saw", s.ramp(300, 60, 0.4)), 0.2]), s.mul(s.decay(0.18), 0.9)), 0.8),
        hurt: render((s) => s.mul(s.mix([s.lowpass(s.osc("saw", s.ramp(150, 55, 0.3)), 600), 0.8], [s.lowpass(s.noise("white", 11), 1200), 0.4]), s.mul(s.decay(0.12), 0.85)), 0.45),
        dash: render((s) => s.mul(s.bandpass(s.noise("white", 6), s.ramp(500, 4200, 0.22), 0.9), s.mul(s.mul(s.ramp(0, 1, 0.05), s.decay(0.09)), 1.8)), 0.3),
        nova: render((s) => s.mul(s.mix(
            [s.osc("sine", s.ramp(170, 28, 0.9)), 1.0], [s.lowpass(s.noise("brown", 8), s.ramp(3200, 150, 0.8)), 1.4], [s.osc("triangle", s.ramp(900, 1800, 0.5)), 0.12]),
            s.mul(s.adsr({ attack: 0.006, decay: 0.7, sustain: 0.0, release: 0.2, hold: 0.0 }), 0.85)), 1.1),
        novaReady: bell([81], 0, 0.35, 0.22),
        attune: bell([57, 64, 69], 0.12, 0.9, 0.35),
        shard: bell([69, 73, 76, 81, 85], 0.09, 1.4, 0.4),
        pickup: bell([76, 83], 0.07, 0.5, 0.4),
        explode: render((s) => s.mul(s.mix([s.lowpass(s.noise("white", 13), s.ramp(3000, 200, 0.3)), 1.0], [s.osc("sine", s.ramp(110, 35, 0.3)), 0.8]), s.mul(s.decay(0.09), 0.8)), 0.4),
        spawn: render((s) => s.mul(s.mix([s.osc("sine", s.ramp(60, 150, 0.35)), 0.5], [s.bandpass(s.noise("pink", 21), 500, 1.2), 0.5]), s.mul(s.mul(s.ramp(0, 1, 0.18), s.decay(0.25)), 0.35)), 0.5),
        open: bell([57, 60, 64, 69, 72, 76], 0.16, 1.8, 0.35),
        win: bell([60, 64, 67, 72, 76, 79, 84], 0.13, 2.4, 0.4),
        lose: bell([69, 65, 62, 57, 50], 0.28, 2.2, 0.38),
        click: render((s) => s.mul(s.osc("sine", 880), s.mul(s.decay(0.02), 0.5)), 0.08),
        start: bell([57, 64, 69, 76], 0.1, 1.2, 0.35),
        tick: render((s) => s.mul(s.osc("sine", 1320), s.mul(s.decay(0.015), 0.35)), 0.06),
        warn: render((s) => s.mul(s.osc("square", 440), s.mul(s.adsr({ attack: 0.005, decay: 0.05, sustain: 0.6, release: 0.08, hold: 0.12 }), 0.18)), 0.3),
    };
}

/** Deterministic pseudo random numbers for the music (a tiny LCG so that every start sounds the same). */
function lcg(seed: number): () => number {
    let x = seed >>> 0;
    return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/**
 * Two loops of 21.33 s (4 chords of 2 bars at 90 bpm in A minor: Am, F, C, G).
 * `calm`: a slow pad, a sub bass and sparse bell notes. `combat`: a driving bass, a kick, hats and a plucked arpeggio.
 */
function makeMusic(): { calm: Float32Array; combat: Float32Array } {
    const bpm = 90, beat = 60 / bpm, bars = 8, length = Math.round(RATE * beat * 4 * bars);
    const calm = new Float32Array(length), combat = new Float32Array(length);
    const chords = [[57, 60, 64], [53, 57, 60], [48, 55, 64], [55, 59, 62]];       // Am F C G (pad voicings)
    const roots = [33, 29, 36, 31];
    const scale = [69, 72, 74, 76, 79, 81, 84];                                      // A minor pentatonic-ish bells
    const rnd = lcg(7);
    const twoPi = Math.PI * 2;

    const addSine = (buf: Float32Array, t0: number, dur: number, f: number, gain: number, attack: number, release: number, wave: "sine" | "tri" | "saw" = "sine", f1?: number): void => {
        const start = Math.round(t0 * RATE), n = Math.round(dur * RATE);
        let phase = 0;
        for (let i = 0; i < n; i++) {
            const t = i / RATE;
            const env = Math.min(1, t / attack) * Math.min(1, (dur - t) / release);
            const fr = f1 === undefined ? f : f + (f1 - f) * (t / dur);
            phase += fr / RATE;
            const p = phase - Math.floor(phase);
            const v = wave === "sine" ? Math.sin(p * twoPi) : wave === "tri" ? 4 * Math.abs(p - 0.5) - 1 : 2 * p - 1;
            const idx = (start + i) % length;
            buf[idx]! += v * env * gain;
        }
    };
    const addNoise = (buf: Float32Array, t0: number, dur: number, gain: number, decay: number, hp: number): void => {
        const start = Math.round(t0 * RATE), n = Math.round(dur * RATE);
        let prev = 0;
        for (let i = 0; i < n; i++) {
            const w = rnd() * 2 - 1;
            const hpv = w - prev * hp;
            prev = w;
            buf[(start + i) % length]! += hpv * Math.exp(-i / RATE / decay) * gain;
        }
    };

    for (let c = 0; c < 4; c++) {
        const t0 = c * beat * 8, dur = beat * 8;
        // pad: three notes, each a pair of slightly detuned triangle waves with a slow swell
        for (const note of chords[c]!) {
            addSine(calm, t0, dur + 0.8, hz(note) * 0.998, 0.07, 1.4, 1.6, "tri");
            addSine(calm, t0, dur + 0.8, hz(note) * 1.003, 0.07, 1.4, 1.6, "tri");
            addSine(calm, t0, dur + 0.8, hz(note + 12), 0.025, 2.0, 1.6, "sine");
        }
        addSine(calm, t0, dur + 0.5, hz(roots[c]!), 0.22, 0.3, 1.0, "sine");
        // bells
        for (let b = 0; b < 8; b += 1) {
            if (rnd() < 0.45) {
                const note = scale[Math.floor(rnd() * scale.length)]!;
                const bt = t0 + (b + (rnd() < 0.3 ? 0.5 : 0)) * beat;
                addSine(calm, bt, 1.6, hz(note), 0.05, 0.004, 1.5, "sine");
                addSine(calm, bt, 0.8, hz(note) * 2.76, 0.012, 0.004, 0.7, "sine");
            }
        }
        // combat layer: bass pulse on eighths, kick on every beat, hats, plucked arpeggio on sixteenths
        for (let e = 0; e < 16; e++) {
            const et = t0 + e * beat * 0.5;
            const accent = e % 4 === 0 ? 1 : 0.7;
            addSine(combat, et, beat * 0.45, hz(roots[c]! + 12), 0.2 * accent, 0.004, 0.18, "saw");
            if (e % 2 === 1) addNoise(combat, et, 0.05, 0.05, 0.02, 0.9);
        }
        for (let b = 0; b < 8; b++) {
            const bt = t0 + b * beat;
            addSine(combat, bt, 0.28, 120, 0.5, 0.002, 0.2, "sine", 38);
            if (b % 2 === 1) addNoise(combat, bt, 0.16, 0.14, 0.05, 0.6);
        }
        const arp = chords[c]!;
        for (let s = 0; s < 32; s++) {
            const st = t0 + s * beat * 0.25;
            const note = arp[(s * 2 + (s >> 3)) % 3]! + 12 + (s % 8 >= 4 ? 12 : 0);
            addSine(combat, st, beat * 0.4, hz(note), 0.045, 0.003, 0.25, "tri");
        }
    }
    // normalize both to the same peak
    for (const buf of [calm, combat]) {
        let peak = 1e-6;
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        const g = 0.55 / peak;
        for (let i = 0; i < buf.length; i++) buf[i]! *= g;
        // fade the ends a few ms so that the loop does not click
        const f = Math.round(RATE * 0.01);
        for (let i = 0; i < f; i++) { buf[i]! *= i / f; buf[buf.length - 1 - i]! *= i / f; }
    }
    return { calm, combat };
}

/** Everything the game plays. Create it once; `play` is cheap. */
export class GameAudio {
    readonly system: AudioSystem;
    private readonly sfx = new Map<SfxName, Sound>();
    private calm: AudioSource | null = null;
    private combat: AudioSource | null = null;
    private musicSounds: { calm: Sound; combat: Sound } | null = null;
    private masterVolume = 1;
    private musicVolume = 0.55;

    constructor(system: AudioSystem) {
        this.system = system;
        const fx = makeEffects();
        for (const [name, samples] of Object.entries(fx) as [SfxName, Float32Array][]) this.sfx.set(name, system.createSound(samples, RATE, 1, name));
        const m = makeMusic();
        this.musicSounds = { calm: system.createSound(m.calm, RATE, 1, "music calm"), combat: system.createSound(m.combat, RATE, 1, "music combat") };
    }

    play(name: SfxName, options: { volume?: number; pitch?: number; position?: [number, number, number] } = {}): void {
        const sound = this.sfx.get(name);
        if (!sound) return;
        this.system.play(sound, {
            volume: (options.volume ?? 1) * this.masterVolume, pitch: options.pitch ?? 1, name,
            ...(options.position ? { position: options.position, minDistance: 8, maxDistance: 90 } : {}),
        });
    }

    /** Plays the sound of a game event (positional where it comes from the world). */
    event(e: GameEvent, y: number): void {
        const at: [number, number, number] = [e.x, y + 1, e.z];
        switch (e.type) {
            case "shot": this.play("shot", { volume: 0.35, pitch: 0.95 + Math.random() * 0.1 }); break;
            case "enemyShot": this.play("enemyShot", { volume: 0.5, position: at }); break;
            case "hit": this.play("hit", { volume: 0.5, pitch: 0.9 + Math.random() * 0.25, position: at }); break;
            case "kill": this.play(e.kind === "brute" ? "killBig" : "kill", { volume: e.kind === "brute" ? 0.9 : 0.5, pitch: Math.min(1.5, 0.9 + (e.n ?? 0) * 0.015), position: at }); break;
            case "hurt": this.play("hurt", { volume: 0.9 }); break;
            case "dash": this.play("dash", { volume: 0.55 }); break;
            case "nova": this.play("nova", { volume: 0.9 }); break;
            case "attune": this.play("attune", { volume: 0.7 }); break;
            case "shard": this.play("shard", { volume: 0.9 }); break;
            case "pickup": this.play("pickup", { volume: 0.7 }); break;
            case "explode": this.play("explode", { volume: 0.55, position: at }); break;
            case "spawn": break;
            case "open": this.play("open", { volume: 0.9 }); break;
            case "win": this.play("win", { volume: 1 }); break;
            case "lose": this.play("lose", { volume: 1 }); break;
            case "impact": case "drop": case "ready": break;
        }
    }

    startMusic(): void {
        if (this.calm || !this.musicSounds) return;
        this.calm = this.system.play(this.musicSounds.calm, { loop: true, volume: this.musicVolume * this.masterVolume, name: "music calm" });
        this.combat = this.system.play(this.musicSounds.combat, { loop: true, volume: 0, name: "music combat" });
    }

    /** `intensity` 0..1: how much of the combat layer is mixed in; `duck` 0..1 lowers everything (pause menu). */
    setMusic(intensity: number, duck = 1): void {
        if (this.calm) this.calm.volume = this.musicVolume * this.masterVolume * duck * (1 - 0.35 * intensity);
        if (this.combat) this.combat.volume = this.musicVolume * this.masterVolume * duck * intensity * 0.9;
    }

    setVolume(v: number): void { this.masterVolume = v; }
    update(): void { this.system.update(); }
}
