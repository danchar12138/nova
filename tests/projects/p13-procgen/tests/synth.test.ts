// Procedural audio: the synthesis graph produces the expected spectrum and envelope; ray traced room impulses depend on the room.
import { Physics, Synth, convolve, roomImpulse, rt60, synthPresets } from "nova";
import { describe, expect, it } from "nova/test";

function dominantFrequency(x: Float32Array, sr: number): number {
    // zero crossings of the first 0.2 s
    let crossings = 0;
    const n = Math.min(x.length, Math.floor(0.2 * sr));
    for (let i = 1; i < n; i++) if (x[i - 1]! < 0 && x[i]! >= 0) crossings++;
    return crossings / (n / sr);
}

describe("synth", () => {
    it("an oscillator through an envelope has the pitch and the envelope shape", () => {
        const s = new Synth();
        const out = s.render(s.mul(s.osc("sine", 440), s.adsr({ attack: 0.05, decay: 0.05, sustain: 0.5, release: 0.1, hold: 0.3 })), 0.6);
        expect(Math.abs(dominantFrequency(out, s.sampleRate) - 440) < 8).toBe(true);
        const peak = (a: number, b: number): number => { let m = 0; for (let i = Math.floor(a * s.sampleRate); i < Math.floor(b * s.sampleRate); i++) m = Math.max(m, Math.abs(out[i]!)); return m; };
        expect(peak(0.04, 0.06) > 0.9).toBe(true);        // attack peak
        expect(Math.abs(peak(0.2, 0.28) - 0.5) < 0.05).toBe(true);      // sustain
        expect(peak(0.5, 0.6) < 0.01).toBe(true);        // released
    });

    it("a lowpass filter removes the high frequencies", () => {
        const s = new Synth();
        const rms = (x: Float32Array): number => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
        const low = rms(s.render(s.lowpass(s.osc("sine", 200), 1000), 0.3)), high = rms(s.render(s.lowpass(s.osc("sine", 8000), 1000), 0.3));
        expect(low > 0.6 && high < 0.05).toBe(true);
    });

    it("presets render finite, non-silent sounds", () => {
        for (const [name, fn] of Object.entries(synthPresets)) {
            const x = (fn as () => Float32Array)();
            let peak = 0;
            for (const v of x) { expect(Number.isFinite(v)).toBe(true); peak = Math.max(peak, Math.abs(v)); }
            expect(`${name} ${peak > 0.05 && peak <= 1.2}`).toBe(`${name} true`);
        }
    });

    it("convolution with a delayed impulse delays the signal", () => {
        const dry = Float32Array.from([1, 0.5, 0.25, 0]);
        const ir = new Float32Array(10);
        ir[3] = 1;
        const wet = convolve(dry, ir);
        expect(wet.length).toBe(13);
        expect(Math.abs(wet[3]! - 1) < 1e-5 && Math.abs(wet[4]! - 0.5) < 1e-5 && Math.abs(wet[0]!) < 1e-5).toBe(true);
    });
});

describe("room acoustics", () => {
    function room(size: number, physics: Physics): void {
        const t = 0.5;
        physics.addBody({ shape: "box", halfExtents: [size, t, size], motion: "static", position: [0, -t, 0] });
        physics.addBody({ shape: "box", halfExtents: [size, t, size], motion: "static", position: [0, 2 * size + t, 0] });
        for (const s of [-1, 1]) {
            physics.addBody({ shape: "box", halfExtents: [t, size, size], motion: "static", position: [s * (size + t), size, 0] });
            physics.addBody({ shape: "box", halfExtents: [size, size, t], motion: "static", position: [0, size, s * (size + t)] });
        }
    }

    it("a bigger room rings longer than a small one, and a damped room less than a bare one", () => {
        const opts = { rays: 1500, bounces: 40, seconds: 3, seed: 1 };
        // the physics world is a singleton: one room at a time
        const small = new Physics();
        room(2.5, small);
        const irSmall = roomImpulse(small, [0, 1.2, 0], [1.5, 1.2, 0], { ...opts, absorption: 0.2 });
        small.dispose();
        const big = new Physics();
        room(9, big);
        const irBig = roomImpulse(big, [0, 4, 0], [5, 4, 0], { ...opts, absorption: 0.2 });
        const irDamped = roomImpulse(big, [0, 4, 0], [5, 4, 0], { ...opts, absorption: 0.7 });
        big.dispose();
        const a = rt60(irSmall), b = rt60(irBig), c = rt60(irDamped);
        expect(a > 0.05).toBe(true);
        expect(b > a * 1.5).toBe(true);
        expect(c < b * 0.7).toBe(true);
        // direct sound arrives first, after distance / 343 m/s
        const first = irSmall.findIndex((v) => Math.abs(v) > 0);
        expect(Math.abs(first / 48000 - 1.5 / 343) < 0.001).toBe(true);
    });
});
