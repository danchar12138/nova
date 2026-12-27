// Procedural audio: a graph of synthesis nodes (oscillators, noise, envelopes, filters, delay, reverb, mixing) rendered to samples, and ray traced room
// acoustics (impulse responses from rays bounced in the physics world, convolution). The samples become a Sound with `audio.createSound`.
//
//   const s = new Synth();
//   const tone = s.mul(s.osc("saw", s.add(220, s.mul(s.osc("sine", 5), 4))), s.adsr({ attack: 0.01, decay: 0.2, sustain: 0.4, release: 0.3, hold: 0.5 }));
//   s.writeWav(".nova/lead.wav", s.lowpass(tone, 1800), 1.2);
//   const wet = convolve(samples, roomImpulse(physics, [0, 1.5, 0], [3, 1.6, 2]));      // the sound as heard in the room

import { writeWav, type PcmAudio, type WavFile, type WavWriteOptions } from "./audio";
import { NovaError } from "./errors";
import type { Physics, Vec3 } from "./physics";

/** A value that is constant (a number) or comes from another node. */
export type SynthInput = number | SynthNode;

/**
 * One node of the synthesis graph. Create nodes with the {@link Synth} methods.
 *
 * @example
 * const s = new Synth();
 * const tone: SynthNode = s.mul(s.osc("sine", 440), s.decay(0.2));
 * const samples = s.render(tone, 0.5);
 */
export abstract class SynthNode {
    private lastRender?: symbol;
    private lastSample = -1;
    private lastValue = 0;
    constructor(protected readonly synth: Synth) {}
    /** Computes the output for the current sample; called at most once per sample. */
    protected abstract compute(): number;
    /** Output at the sample being rendered (memoized: a node used twice is computed once). */
    value(): number {
        // Frame zero can follow frame zero after a one-frame render or a failed attempt.
        if (this.lastSample !== this.synth.sample || this.lastRender !== this.synth["activeRender"]) {
            this.lastRender = this.synth["activeRender"];
            this.lastSample = this.synth.sample;
            this.lastValue = this.compute();
        }
        return this.lastValue;
    }
    protected read(v: SynthInput): number { return this.synth.read(v); }
}

type Wave = "sine" | "square" | "saw" | "triangle";

class Osc extends SynthNode {
    private phase = 0;
    constructor(s: Synth, private wave: Wave, private freq: SynthInput) { super(s); }
    protected compute(): number {
        const f = this.read(this.freq);
        this.phase += f / this.synth.sampleRate;
        this.phase -= Math.floor(this.phase);
        const p = this.phase;
        switch (this.wave) {
            case "sine": return Math.sin(p * Math.PI * 2);
            case "square": return p < 0.5 ? 1 : -1;
            case "saw": return 2 * p - 1;
            default: return 4 * Math.abs(p - 0.5) - 1;
        }
    }
}

class Noise extends SynthNode {
    private seed: number;
    private b0 = 0; private b1 = 0; private b2 = 0; private brown = 0;
    constructor(s: Synth, private color: "white" | "pink" | "brown", seed: number) { super(s); this.seed = seed >>> 0 || 1; }
    private rnd(): number { this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0; return (this.seed / 4294967296) * 2 - 1; }
    protected compute(): number {
        const w = this.rnd();
        if (this.color === "white") return w;
        if (this.color === "brown") { this.brown = (this.brown + 0.02 * w) / 1.02; return this.brown * 3.5; }
        this.b0 = 0.99765 * this.b0 + w * 0.099046; this.b1 = 0.963 * this.b1 + w * 0.2965164; this.b2 = 0.57 * this.b2 + w * 1.0526913;
        return (this.b0 + this.b1 + this.b2 + w * 0.1848) * 0.2;
    }
}

class Adsr extends SynthNode {
    constructor(s: Synth, private o: { attack: number; decay: number; sustain: number; release: number; hold: number; start: number }) { super(s); }
    protected compute(): number {
        const { attack, decay, sustain, release, hold, start } = this.o;
        const t = this.synth.time - start;
        if (t < 0) return 0;
        if (t < attack) return t / Math.max(attack, 1e-6);
        if (t < attack + decay) return 1 - (1 - sustain) * ((t - attack) / Math.max(decay, 1e-6));
        if (t < hold) return sustain;
        const r = (t - Math.max(hold, attack + decay)) / Math.max(release, 1e-6);
        return r >= 1 ? 0 : sustain * (1 - r);
    }
}

class Func extends SynthNode {
    constructor(s: Synth, private fn: () => number) { super(s); }
    protected compute(): number { return this.fn(); }
}

class Biquad extends SynthNode {
    private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
    constructor(s: Synth, private src: SynthInput, private kind: "lowpass" | "highpass" | "bandpass", private cutoff: SynthInput, private q: SynthInput) { super(s); }
    protected compute(): number {
        const x = this.read(this.src), fc = Math.min(Math.max(this.read(this.cutoff), 10), this.synth.sampleRate * 0.45), q = Math.max(this.read(this.q), 0.05);
        const w = (2 * Math.PI * fc) / this.synth.sampleRate, cw = Math.cos(w), alpha = Math.sin(w) / (2 * q);
        let b0: number, b1: number, b2: number;
        if (this.kind === "lowpass") { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; } else if (this.kind === "highpass") { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; } else { b0 = alpha; b1 = 0; b2 = -alpha; }
        const a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
        const y = (b0 * x + b1 * this.x1 + b2 * this.x2 - a1 * this.y1 - a2 * this.y2) / a0;
        this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
        return y;
    }
}

class Delay extends SynthNode {
    private buf: Float32Array;
    private pos = 0;
    constructor(s: Synth, private src: SynthInput, seconds: number, private feedback: number, private mixAmount: number) {
        super(s);
        this.buf = new Float32Array(Math.max(1, Math.round(seconds * s.sampleRate)));
    }
    protected compute(): number {
        const x = this.read(this.src), d = this.buf[this.pos]!;
        this.buf[this.pos] = x + d * this.feedback;
        this.pos = (this.pos + 1) % this.buf.length;
        return x * (1 - this.mixAmount) + d * this.mixAmount;
    }
}

/** A Schroeder reverb: four parallel combs and two allpass filters. */
class Reverb extends SynthNode {
    private combs: { buf: Float32Array; pos: number; damp: number }[];
    private allpass: { buf: Float32Array; pos: number }[];
    constructor(s: Synth, private src: SynthInput, private decay: number, private wet: number) {
        super(s);
        const sr = s.sampleRate;
        this.combs = [0.0297, 0.0371, 0.0411, 0.0437].map((t) => ({ buf: new Float32Array(Math.round(t * sr)), pos: 0, damp: 0 }));
        this.allpass = [0.005, 0.0017].map((t) => ({ buf: new Float32Array(Math.round(t * sr)), pos: 0 }));
    }
    protected compute(): number {
        const x = this.read(this.src);
        let sum = 0;
        for (const c of this.combs) {
            const delaySeconds = c.buf.length / this.synth.sampleRate;
            const g = Math.pow(10, (-3 * delaySeconds) / Math.max(this.decay, 0.05));
            const y = c.buf[c.pos]!;
            c.damp = y * 0.6 + c.damp * 0.4;
            c.buf[c.pos] = x + c.damp * g;
            c.pos = (c.pos + 1) % c.buf.length;
            sum += y;
        }
        let y = sum * 0.25;
        for (const a of this.allpass) {
            const d = a.buf[a.pos]!;
            const v = y + d * 0.7;
            a.buf[a.pos] = v;
            a.pos = (a.pos + 1) % a.buf.length;
            y = d - v * 0.7;
        }
        return x * (1 - this.wet) + y * this.wet;
    }
}

/** The synthesis graph and its clock. */
export class Synth {
    private activeRender?: symbol;
    /** Sample being rendered and the time of it in seconds (read by nodes). */
    sample = 0;
    get time(): number { return this.sample / this.sampleRate; }
    /** Positive integer sample rate in Hz. WAV output supports 8000..384000 Hz. */
    constructor(readonly sampleRate = 48000) {
        if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
            throw new NovaError("NV-AUDIO-0001", `Synth requires a positive integer sampleRate in Hz, got ${sampleRate}`);
        }
    }

    private checkNode(node: SynthNode): void {
        if (!(node instanceof SynthNode) || node["synth"] !== this) throw new NovaError("NV-AUDIO-0001", "Expected a node from this Synth");
    }

    /** Value of an input (a number or a node from this graph) at the current sample. */
    read(v: SynthInput): number {
        if (typeof v === "number") return v;
        this.checkNode(v);
        return v.value();
    }

    /** Oscillator; `frequency` may be a node (vibrato, FM). */
    osc(wave: Wave, frequency: SynthInput): SynthNode { return new Osc(this, wave, frequency); }
    /** White, pink or brown noise. */
    noise(color: "white" | "pink" | "brown" = "white", seed = 1): SynthNode { return new Noise(this, color, seed); }
    /** Attack-decay-sustain-release envelope 0..1 that starts at `start` seconds; the key is held until `hold` seconds. */
    adsr(o: { attack?: number; decay?: number; sustain?: number; release?: number; hold?: number; start?: number } = {}): SynthNode {
        const attack = o.attack ?? 0.01, decay = o.decay ?? 0.1, sustain = o.sustain ?? 0.7, release = o.release ?? 0.2;
        return new Adsr(this, { attack, decay, sustain, release, hold: o.hold ?? attack + decay, start: o.start ?? 0 });
    }
    /** Any function of the sample clock (`synth.time`) as a node. */
    custom(fn: () => number): SynthNode { return new Func(this, fn); }
    add(a: SynthInput, b: SynthInput): SynthNode { return new Func(this, () => this.read(a) + this.read(b)); }
    mul(a: SynthInput, b: SynthInput): SynthNode { return new Func(this, () => this.read(a) * this.read(b)); }
    /** Mix of nodes with gains. */
    mix(...inputs: (SynthInput | [SynthInput, number])[]): SynthNode {
        return new Func(this, () => { let s = 0; for (const i of inputs) s += Array.isArray(i) ? this.read(i[0]) * i[1] : this.read(i); return s; });
    }
    /** Linear ramp of a value from `from` to `to` over `seconds` (then holds); for pitch sweeps. */
    ramp(from: number, to: number, seconds: number, start = 0): SynthNode {
        return new Func(this, () => { const t = Math.min(1, Math.max(0, (this.time - start) / seconds)); return from + (to - from) * t; });
    }
    /** Exponential decay 1 -> 0 with the given time constant (seconds). */
    decay(timeConstant: number, start = 0): SynthNode { return new Func(this, () => (this.time < start ? 0 : Math.exp(-(this.time - start) / timeConstant))); }
    lowpass(src: SynthInput, cutoff: SynthInput, q: SynthInput = 0.707): SynthNode { return new Biquad(this, src, "lowpass", cutoff, q); }
    highpass(src: SynthInput, cutoff: SynthInput, q: SynthInput = 0.707): SynthNode { return new Biquad(this, src, "highpass", cutoff, q); }
    bandpass(src: SynthInput, center: SynthInput, q: SynthInput = 2): SynthNode { return new Biquad(this, src, "bandpass", center, q); }
    /** Feedback delay (延迟回声). `seconds` rounds to whole samples, minimum one. `mix` is the delayed fraction.
     * @effect 让声音延后重复，形成逐渐减弱的回声。Repeat the signal after a delay to produce echoes.
     */
    delay(src: SynthInput, seconds: number, feedback = 0.35, mix = 0.4): SynthNode { return new Delay(this, src, seconds, feedback, mix); }
    /** Synthesized reverberation (混响) on a mono signal. `decaySeconds` controls the tail. */
    reverb(src: SynthInput, decaySeconds = 1.5, wet = 0.3): SynthNode { return new Reverb(this, src, decaySeconds, wet); }
    /** Soft clipper (tanh), for drive and to keep the peak below 1. */
    softClip(src: SynthInput, drive = 1): SynthNode { return new Func(this, () => Math.tanh(this.read(src) * drive)); }

    /** Renders mono Float32 samples. Positive seconds must round to at least one frame and under 4 GiB of PCM.
     * The clock restarts at zero. Node state such as oscillator phase persists, including after errors.
     * Inside a custom node use {@link read} to evaluate the same graph without restarting its clock. */
    render(node: SynthNode, seconds: number): Float32Array {
        if (this.activeRender) throw new NovaError("NV-AUDIO-0001", "Synth.render cannot restart the active graph. Use Synth.read inside a node");
        const n = Number.isFinite(seconds) ? Math.round(seconds * this.sampleRate) : 0;
        if (n < 1 || n * Float32Array.BYTES_PER_ELEMENT > 0xffffffff) {
            throw new NovaError("NV-AUDIO-0001", `Synth.render requires positive seconds rounding to at least one frame and under 4 GiB of PCM, got ${seconds} s at ${this.sampleRate} Hz`);
        }
        this.checkNode(node);
        let out: Float32Array;
        try { out = new Float32Array(n); } catch { throw new NovaError("NV-AUDIO-0001", `Synth.render cannot allocate ${n} mono frames`); }
        this.activeRender = Symbol();
        try {
            for (this.sample = 0; this.sample < n; this.sample++) {
                out[this.sample] = node.value();
                if (!Number.isFinite(out[this.sample])) throw new NovaError("NV-AUDIO-0001", `Synth.render nonfinite sample at frame ${this.sample}`);
            }
            return out;
        } finally {
            this.sample = 0;
            this.activeRender = undefined;
        }
    }

    /** Renders once, keeping the mono format and Hz with the editable samples for {@link encodeWav} or {@link writeWav}.
     * @example const pcm = s.renderPcm(node, 0.5); pcm.samples[0] = 0; writeWav(".nova/edited.wav", pcm); */
    renderPcm(node: SynthNode, seconds: number): PcmAudio {
        return { samples: this.render(node, seconds), sampleRate: this.sampleRate, channels: 1 };
    }

    /** Renders a node directly to a standalone mono PCM16 WAV under `.nova/` or `saves/` without a mixer.
     * Duration in seconds rounds to whole frames. Requires 8000..384000 Hz and finite samples in [-1, 1].
     * Existing files require `overwrite: true`. To edit first, pass {@link renderPcm} output to the standalone `writeWav`.
     * @effect 将合成节点的声音单独保存为可播放的 WAV 文件。Save synthesized audio without video or a sound device.
     * @example const file = s.writeWav(".nova/take.wav", node, 0.5);
     */
    writeWav(path: string, node: SynthNode, seconds: number, options?: WavWriteOptions): WavFile {
        return writeWav(path, () => this.renderPcm(node, seconds), options);
    }
}

/** Options of {@link roomImpulse}. */
export interface RoomImpulseOptions {
    /** Rays traced from the source (default 4000). */
    rays?: number;
    /** Reflections per ray (default 24). */
    bounces?: number;
    /** Fraction of energy absorbed at every reflection, 0..1 (default 0.25: plaster and wood). */
    absorption?: number;
    /** Radius of the listener, meters (default 0.6). */
    listenerRadius?: number;
    /** Length of the response, seconds (default 2). */
    seconds?: number;
    /** Layers that reflect sound (Physics layer mask, default all). */
    layerMask?: number;
    sampleRate?: number;
    seed?: number;
}

/**
 * Ray traced room acoustics: rays leave the source in all directions and bounce specularly off the physics geometry; every time a ray passes through the
 * listener's sphere, its remaining energy is added to the echogram at the arrival time (path length / 343 m/s). The echogram shapes noise into an impulse
 * response with the direct sound first, early reflections and a reverb tail whose decay follows the room (a small stone room rings, a big absorbing hall does not).
 * Returns the response samples; use {@link convolve} to apply it to a dry sound, and {@link rt60} to read the decay time.
 */
export function roomImpulse(physics: Physics, source: Vec3, listener: Vec3, options: RoomImpulseOptions = {}): Float32Array {
    const rays = options.rays ?? 4000, bounces = options.bounces ?? 24, absorption = options.absorption ?? 0.25, radius = options.listenerRadius ?? 0.6;
    const sr = options.sampleRate ?? 48000, seconds = options.seconds ?? 2, c = 343;
    const bins = Math.ceil(seconds * sr);
    const echo = new Float32Array(bins);
    // direct path (if not occluded)
    const dx = listener[0] - source[0], dy = listener[1] - source[1], dz = listener[2] - source[2];
    const dist = Math.hypot(dx, dy, dz);
    const direct = physics.raycast(source, [dx / dist, dy / dist, dz / dist], dist, { layerMask: options.layerMask });
    if (!direct) echo[Math.min(bins - 1, Math.round((dist / c) * sr))]! += 1 / Math.max(dist, 0.3);
    let seed = (options.seed ?? 1) >>> 0 || 1;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let r = 0; r < rays; r++) {
        const y = 1 - (r + 0.5) * (2 / rays), rad = Math.sqrt(Math.max(0, 1 - y * y)), phi = r * golden;
        let dir: Vec3 = [Math.cos(phi) * rad, y, Math.sin(phi) * rad];
        let origin: Vec3 = source;
        let travelled = 0, energy = 1 / rays;
        for (let b = 0; b < bounces; b++) {
            const hit = physics.raycast(origin, dir, 200, { layerMask: options.layerMask });
            const segment = hit ? hit.distance : 200;
            // Closest approach of the segment to the listener.
            const ox = listener[0] - origin[0], oy = listener[1] - origin[1], oz = listener[2] - origin[2];
            const t = Math.min(Math.max(ox * dir[0] + oy * dir[1] + oz * dir[2], 0), segment);
            const px = origin[0] + dir[0] * t - listener[0], py = origin[1] + dir[1] * t - listener[1], pz = origin[2] + dir[2] * t - listener[2];
            if (b > 0 && px * px + py * py + pz * pz < radius * radius) {
                const bin = Math.round(((travelled + t) / c) * sr);
                if (bin < bins) echo[bin]! += energy * 40;
            }
            if (!hit) break;
            travelled += segment;
            energy *= 1 - absorption;
            if (travelled / c > seconds) break;
            // specular reflection about the surface normal
            const n = hit.normal, d = dir[0] * n[0] + dir[1] * n[1] + dir[2] * n[2];
            dir = [dir[0] - 2 * d * n[0], dir[1] - 2 * d * n[1], dir[2] - 2 * d * n[2]];
            origin = [hit.point[0] + n[0] * 1e-3, hit.point[1] + n[1] * 1e-3, hit.point[2] + n[2] * 1e-3];
        }
    }
    // Echogram -> impulse response: smooth the energy in 2 ms windows and modulate signed noise with its square root.
    const win = Math.max(1, Math.round(0.002 * sr));
    const ir = new Float32Array(bins);
    const first = echo.findIndex((v) => v > 0);
    if (first >= 0) ir[first] = Math.sqrt(echo[first]!);
    for (let i = Math.max(first + 1, 0); i < bins; i += win) {
        let e = 0;
        for (let k = i; k < Math.min(bins, i + win); k++) e += echo[k]!;
        const amp = Math.sqrt(e / win);
        for (let k = i; k < Math.min(bins, i + win); k++) ir[k] = amp * (rnd() * 2 - 1) * 1.7;
    }
    return ir;
}

/** Reverberation time (seconds for the energy to fall by 60 dB) of an impulse response, from Schroeder backward integration (-5 to -25 dB, extrapolated). */
export function rt60(ir: Float32Array, sampleRate = 48000): number {
    const n = ir.length;
    // The direct sound is left out: the decay time is that of the reverberation after it.
    const first = ir.findIndex((v) => v !== 0);
    if (first < 0) return 0;
    const start = Math.min(n - 1, first + Math.round(0.004 * sampleRate));
    const edc = new Float64Array(n);
    let acc = 0;
    for (let i = n - 1; i >= start; i--) { acc += ir[i]! * ir[i]!; edc[i] = acc; }
    if (acc <= 0) return 0;
    const db = (i: number): number => 10 * Math.log10(edc[i]! / acc + 1e-30);
    let a = -1, b = -1;
    for (let i = start; i < n; i++) { const d = db(i); if (a < 0 && d <= -5) a = i; if (b < 0 && d <= -25) { b = i; break; } }
    if (a < 0 || b <= a) return 0;
    return ((b - a) / sampleRate) * 3;
}

/** Convolves a dry signal with an impulse response (FFT based); the result has `dry.length + ir.length - 1` samples. */
export function convolve(dry: Float32Array, ir: Float32Array): Float32Array {
    const n = dry.length + ir.length - 1;
    let size = 1;
    while (size < n) size <<= 1;
    const ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
    ar.set(dry);
    br.set(ir);
    fft(ar, ai, false);
    fft(br, bi, false);
    for (let i = 0; i < size; i++) { const r = ar[i]! * br[i]! - ai[i]! * bi[i]!, im = ar[i]! * bi[i]! + ai[i]! * br[i]!; ar[i] = r; ai[i] = im; }
    fft(ar, ai, true);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = ar[i]! / size;
    return out;
}

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = ((inverse ? 2 : -2) * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < len / 2; k++) {
                const a = i + k, b = i + k + len / 2;
                const tr = re[b]! * cr - im[b]! * ci, ti = re[b]! * ci + im[b]! * cr;
                re[b] = re[a]! - tr; im[b] = im[a]! - ti;
                re[a] = re[a]! + tr; im[a] = im[a]! + ti;
                const nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
    }
}
