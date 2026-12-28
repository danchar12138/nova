// Mixer buses (volume, mute, ducking) and reverb (fixed and zones), checked on the offline mix: no sound card, so every number is reproducible.
import { describe, expect, it } from "nova/test";
import { AudioSystem, Physics } from "nova";

const RATE = 48000;
const rms = (x: Float32Array, from = 0, to = x.length / 2): number => {
    let s = 0;
    for (let i = from; i < to; i++) s += x[i * 2]! ** 2 + x[i * 2 + 1]! ** 2;
    return Math.sqrt(s / (2 * Math.max(1, to - from)));
};
const settle = (audio: AudioSystem): void => { audio.update(); audio.render(RATE / 2); };   // let 20 ms ramps finish

describe("audio buses", () => {
    it("round trips source parameters and rejects nonfinite changes before mixing", () => {
        const audio = new AudioSystem({device:false});
        const tone = audio.createSound(new Float32Array(8192).fill(0.1), RATE, 1);
        const source = audio.play(tone, { volume: 0.25 });
        source.volume += 0.25;
        source.pitch += 0.5;
        expect(source.volume).toBe(0.5);
        expect(source.pitch).toBe(1.5);
        expect(() => { source.volume = NaN; }).toThrow("volume");
        expect(() => { source.pitch = Infinity; }).toThrow("pitch");
        expect(() => { audio.volume = NaN; }).toThrow("volume");
        expect(() => { audio.bus("sfx").volume = NaN; }).toThrow("volume");
        expect(() => audio.play(tone, { volume: NaN })).toThrow("finite");
        expect(source.volume).toBe(0.5);
        expect(audio.render(512).every(Number.isFinite)).toBe(true);
    });
    it("shares segment bodies, listener occlusion and the spatial mix", () => {
        const physics = new Physics({autoStep:false});
        try {
            const audio = new AudioSystem({device:false, physics});
            const wall = physics.addBody({shape:"sphere", motion:"static", radius:0.3, position:[2,0,0]});
            const second = physics.addBody({shape:"sphere", motion:"static", radius:0.3, position:[4,0,0]});
            const hits = [...physics.segmentHits([0,0,0], [6,0,0])];
            expect(hits.length).toBe(2);
            expect(physics.segmentHits([0,0,0], [6,0,0], {ignore:wall})[0]?.body).toBe(second);
            expect(physics.segmentHits([0,0,0], [6,0,0], {layerMask:0}).length).toBe(0);
            expect(hits[0]?.body).toBe(wall);
            expect(hits[1]?.body).toBe(second);
            expect(Math.abs(hits[1]!.distance-3.7)).toBeLessThan(0.001);
            expect(audio.occlusionAt([6,0,0])).toBe(1);
            expect(audio.occlusionAt([6,0,0],[5,0,0])).toBe(0);
            const source = audio.play(audio.createSound(new Float32Array(4096), RATE, 1), {position:[3,0,0]});
            expect(Math.abs(source.info.occlusion-0.6)).toBeLessThan(0.001);
            audio.occlusionAt = () => 0.25;
            audio.update();
            expect(source.info.occlusion).toBe(0.25);
        } finally { physics.dispose(); }
    });
    it("copies the selected interleaved float view and preserves its exact offline mix", () => {
        const audio = new AudioSystem({device:false});
        const samples = Float32Array.from({length:4098},(_,i)=>i%2 ? 0.25 : -0.125);
        const view = samples.subarray(1,-1), reference = Array.from(view);
        const sound = audio.createSound(view,RATE,2);
        samples.fill(0);
        audio.play(sound);
        const first = audio.render(2048);
        const other = new AudioSystem({device:false});
        other.play(other.createSound(reference,RATE,2));
        expect(rms(first)).toBeGreaterThan(0.01);
        expect(Array.from(first)).toEqual(Array.from(other.render(2048)));
    });
    it("tracks offline advances of the current mixer in stereo frames", () => {
        const a = new AudioSystem({ device: false });
        expect(AudioSystem.current === a).toBe(true);
        expect(a.renderedFrames).toBe(0);
        a.render(800);
        a.render(137);
        expect(a.renderedFrames).toBe(937);
        const b = new AudioSystem({ device: false });
        expect(AudioSystem.current === b).toBe(true);
        expect(b.renderedFrames).toBe(0);
    });
    it("volume and mute scale a bus and leave the others alone", () => {
        const audio = new AudioSystem({ device: false });
        const tone = audio.createTone(220, 5);
        audio.play(tone, { bus: "music", loop: true });
        audio.play(tone, { bus: "sfx", loop: true });
        const music = audio.bus("music");
        audio.update();
        const full = rms(audio.render(4800));
        music.volume = 0.5;
        settle(audio);
        const half = rms(audio.render(4800));
        // two equal tones (in phase), one of them halved: 1.5 / 2 of the full level
        expect(Math.abs(half / full - 0.75)).toBeLessThan(0.03);
        music.muted = true;
        settle(audio);
        expect(Math.abs(rms(audio.render(4800)) / full - 0.5)).toBeLessThan(0.03);
        music.muted = false;
        settle(audio);
        expect(Math.abs(rms(audio.render(4800)) / full - 0.75)).toBeLessThan(0.03);
        audio.bus("master").volume = 0.5;
        settle(audio);
        expect(Math.abs(rms(audio.render(4800)) / full - 0.375)).toBeLessThan(0.03);
    });

    it("a child bus follows its parent and ducking lowers a bus while another plays", () => {
        const audio = new AudioSystem({ device: false });
        const steps = audio.bus("steps", { parent: "sfx" });
        audio.bus("sfx").volume = 0.5;
        audio.play(audio.createTone(220, 5), { bus: steps, loop: true });
        settle(audio);
        const level = rms(audio.render(4800));
        const audio2 = new AudioSystem({ device: false });
        audio2.play(audio2.createTone(220, 5), { loop: true });
        settle(audio2);
        expect(Math.abs(level / rms(audio2.render(4800)) - 0.5)).toBeLessThan(0.03);

        // Ducking: music at 0.3 while a (silent) voice line plays, back to 1 after it ends and the release is over.
        const a = new AudioSystem({ device: false });
        a.play(a.createTone(220, 20), { bus: "music", loop: true });
        const line = a.createSound(new Array(RATE).fill(0), RATE, 1, "silent line");
        a.duck({ bus: "music", when: "voice", gain: 0.3, attack: 0.05, release: 0.2 });
        a.update();
        const before = rms(a.render(4800));
        a.play(line, { bus: "voice" });
        a.update();
        a.render(RATE / 10);   // the attack
        const during = rms(a.render(4800));
        expect(Math.abs(during / before - 0.3)).toBeLessThan(0.03);
        a.render(RATE);        // the line ends
        a.update();
        a.render(RATE / 2);    // the release
        expect(Math.abs(rms(a.render(4800)) / before - 1)).toBeLessThan(0.03);
    });
});

describe("audio reverb", () => {
    const burst = (audio: AudioSystem) => audio.createTone(440, 0.1);
    const tail = (audio: AudioSystem): number => {
        audio.update();
        const out = audio.render(RATE);
        return rms(out, Math.round(RATE * 0.4), RATE);   // after the 0.1 s burst has ended
    };

    it("a bus reverb adds a tail, is off by default, and renders the same samples every time", () => {
        const dry = new AudioSystem({ device: false });
        dry.play(burst(dry));
        expect(tail(dry)).toBeLessThan(1e-4);

        const run = (): Float32Array => {
            const a = new AudioSystem({ device: false });
            a.bus("sfx").reverb = { wet: 0.4, room: 0.7, damping: 0.4 };
            a.play(burst(a));
            a.update();
            return a.render(RATE);
        };
        const one = run(), two = run();
        expect(rms(one, Math.round(RATE * 0.4), RATE)).toBeGreaterThan(0.002);
        expect(one.length).toBe(two.length);
        let same = true;
        for (let i = 0; i < one.length; i++) if (one[i] !== two[i]) { same = false; break; }
        expect(same).toBe(true);
    });

    it("a zone turns the reverb on while the listener is inside and off outside", () => {
        const audio = new AudioSystem({ device: false });
        audio.reverbZone({ center: [0, 0, 0], radius: 5, wet: 0.4, room: 0.7, fade: 0.05, blend: 0.5 });
        audio.setListener([20, 0, 0]);
        audio.play(burst(audio));
        expect(tail(audio)).toBeLessThan(1e-4);   // outside
        audio.setListener([0, 0, 0]);
        audio.update();
        audio.render(RATE / 10);                   // the fade in
        audio.play(burst(audio));
        expect(tail(audio)).toBeGreaterThan(0.002);   // inside
        audio.setListener([20, 0, 0]);
        audio.update();
        audio.render(RATE / 2);                    // fade out and ring out
        audio.play(burst(audio));
        expect(tail(audio)).toBeLessThan(0.0005);
    });
});
