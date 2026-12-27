import { AudioSystem, Synth, encodeWav, fs, writeWav, type PcmAudio } from "nova";
import { describe, expect, it } from "nova/test";

describe("WAV export", () => {
    it("renders mono once without touching the mixer and matches the separate PCM and encoding steps", () => {
        const mixer = AudioSystem.current, before = mixer?.renderedFrames;
        const s = new Synth(32000);
        let calls = 0;
        const node = s.custom(() => { calls++; return Math.sin(s.time * 2 * Math.PI * 375) * 0.7; });
        const path = ".nova/test/wav/mono.wav";
        const file = s.writeWav(path, node, 0.12501, { overwrite: true });
        expect(calls).toBe(4000);
        expect(file).toEqual({ path, sampleRate: 32000, channels: 1, frames: 4000, seconds: 0.125, byteLength: 8044 });
        const pcm = s.renderPcm(node, 0.12501);
        const data = new Uint8Array(fs.readFile(path));
        expect(Array.from(data)).toEqual(Array.from(encodeWav(pcm)));
        const view = new DataView(data.buffer);
        const error = pcm.samples.reduce((max, x, i) => Math.max(max, Math.abs(view.getInt16(44 + 2 * i, true) / 32768 - x)), 0);
        expect(error).toBeLessThanOrEqual(0.5 / 32768);
        expect(AudioSystem.current === mixer).toBe(true);
        expect(mixer?.renderedFrames).toBe(before);
        const audio = new AudioSystem({ device: false });
        const sound = audio.load(path);
        expect(sound.duration).toBeCloseTo(0.125, 6);
        audio.play(sound);
        const mix = audio.renderPcm(2048);
        expect(mix.samples.some(v => Math.abs(v) > 0.1)).toBe(true);
        expect(mix.channels).toBe(2);
        expect(mix.sampleRate).toBe(audio.sampleRate);
        for (const n of [0, -1, NaN, 0.5, 2 ** 32]) expect(() => audio.renderPcm(n)).toThrow("frames");
        expect(audio.renderedFrames).toBe(2048);
    });

    it("writes only the replacement stereo view, with exact PCM16 endpoints and channel order", () => {
        const s = new Synth(44100);
        const pcm = s.renderPcm(s.custom(() => 0), 0.1);
        const samples = Float32Array.of(NaN, -1, 1, 0.25, -0.5, 0, -1 / 32768, NaN);
        pcm.samples = samples.subarray(1, -1);
        pcm.channels = 2;
        const file = writeWav(".nova/test/wav/stereo.WAV", pcm, { overwrite: true });
        expect(file.frames).toBe(3);
        expect(file.seconds).toBe(3 / 44100);
        const view = new DataView(fs.readFile(file.path));
        expect(view.byteLength).toBe(56);
        expect(view.getUint32(4, true)).toBe(48);
        expect(view.getUint16(22, true)).toBe(2);
        expect(view.getUint32(24, true)).toBe(44100);
        expect(view.getUint32(28, true)).toBe(176400);
        expect(view.getUint16(32, true)).toBe(4);
        expect(view.getUint32(40, true)).toBe(12);
        expect(Array.from(pcm.samples, (_, i) => view.getInt16(44 + i * 2, true))).toEqual([-32768, 32767, 8192, -16384, 0, -1]);
        expect(pcm.samples[1]).toBe(1);
    });

    it("checks paths before advancing the graph, preserves files through errors and allows explicit replacement", () => {
        const path = ".nova/test/wav/protected.wav";
        fs.writeFile(path, "keep");
        const s = new Synth();
        let calls = 0;
        const node = s.custom(() => { calls++; return 0; });
        expect(() => s.writeWav(path, node, 0.1)).toThrow("already exists");
        for (const bad of ["", "test.wav", ".nova/../test.wav", "saves/x.wav\0.wav", ".nova/a.png"]) {
            expect(() => s.writeWav(bad, node, 0.1)).toThrow("writeWav");
        }
        expect(() => s.writeWav(path, node, 0.1, { overwrite: "false" as unknown as boolean })).toThrow("overwrite");
        expect(calls).toBe(0);
        expect(() => s.writeWav(path, s.custom(() => 2), 0.01, { overwrite: true })).toThrow("samples[0]");
        expect(fs.readText(path)).toBe("keep");
        const file = s.writeWav(path, node, 0.01, { overwrite: true });
        expect(calls).toBe(480);
        expect(fs.readFile(path).byteLength).toBe(file.byteLength);
    });

    it("rejects malformed PCM, unsupported rates and incomplete frames without coercion or clipping", () => {
        const pcm: PcmAudio = { samples: new Float32Array(2), channels: 2, sampleRate: 48000 };
        for (const sampleRate of [0, NaN, 7999, 44100.5, 384001, Infinity]) {
            expect(() => encodeWav({ ...pcm, sampleRate })).toThrow("Hz");
        }
        for (const channels of [0, 1.5, 3]) expect(() => encodeWav({ ...pcm, channels: channels as 1 })).toThrow("channels");
        for (const length of [0, 3]) expect(() => encodeWav({ ...pcm, samples: new Float32Array(length) })).toThrow("frames");
        expect(() => encodeWav({ ...pcm, samples: [0, 0] as unknown as Float32Array })).toThrow("Float32Array");
        for (const value of [NaN, Infinity, -Infinity, 1.1, -1.1]) {
            expect(() => encodeWav({ ...pcm, samples: Float32Array.of(0, value) })).toThrow("samples[1]");
        }
    });

    it("never overwrites a file published by a competing writer", () => {
        let n = 0;
        while (fs.exists(`.nova/test/wav/concurrent-${n}.wav`)) n++;
        const path = `.nova/test/wav/concurrent-${n}.wav`;
        expect(() => writeWav(path, () => {
            fs.writeFile(path, "other writer");
            return { sampleRate: 48000, channels: 1, samples: Float32Array.of(0) };
        })).toThrow();
        expect(fs.readText(path)).toBe("other writer");
    });

    it("rejects bad clocks and foreign nodes, resets on failure and recomputes even one-frame renders", () => {
        const s = new Synth(8000);
        for (const rate of [0, -1, NaN, 48000.1, Infinity]) expect(() => new Synth(rate)).toThrow("sampleRate");
        let value = 0;
        const source = s.custom(() => ++value);
        const node = s.add(source, source);
        for (const seconds of [NaN, -1, 0, 1e-8, Infinity, 1e12]) expect(() => s.render(node, seconds)).toThrow("seconds");
        expect(() => s.render(new Synth().osc("sine", 200), 0.1)).toThrow("this Synth");
        expect(() => s.render(s.custom(() => s.render(node, 0.1)[0]!), 1 / 8000)).toThrow("active graph");
        expect(() => s.render(s.custom(() => s.sample === 2 ? NaN : 0), 0.1)).toThrow("frame 2");
        expect(s.sample).toBe(0);
        expect(s.render(node, 1 / 8000)[0]).toBe(2);
        expect(s.render(node, 1 / 8000)[0]).toBe(4);
    });
});
