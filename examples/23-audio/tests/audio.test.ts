// Audio checks without a sound card: the mixer values against the geometry, and the mixed stereo levels.
import { describe, expect, it } from "nova/test";
import { AudioSystem, stereoLevels } from "nova";
import { BEHIND_WALL, buildDemo } from "../src/scene";

describe("audio", () => {
    it("bearing, distance and attenuation follow the geometry", () => {
        const d = buildDemo();
        d.audio.update();
        const r = d.right.info, b = d.behind.info, w = d.behindWall.info;
        expect(Math.abs(r.bearing - 90)).toBeLessThan(0.5);           // to the right
        expect(Math.abs(r.distance - 4)).toBeLessThan(0.01);
        expect(Math.abs(r.attenuation - 2 / (2 + (4 - 2)))).toBeLessThan(1e-3);   // inverse distance from 2 m: 0.5
        expect(Math.abs(Math.abs(b.bearing) - 180)).toBeLessThan(0.5);   // behind
        expect(Math.abs(b.distance - 12)).toBeLessThan(0.01);
        expect(Math.abs(w.bearing)).toBeLessThan(0.5);                // straight ahead
        expect(Math.abs(w.distance - Math.hypot(BEHIND_WALL[0], BEHIND_WALL[2]))).toBeLessThan(0.01);
        d.audio.logSources();
    });

    it("a wall between listener and source occludes it, an open path does not", () => {
        const d = buildDemo();
        d.audio.update();
        expect(d.right.info.occlusion).toBe(0);
        expect(d.behindWall.info.occlusion).toBeGreaterThan(0.5);
        expect(d.behindWall.info.gain).toBeLessThan(d.behindWall.info.attenuation * 0.6);
    });

    it("the mix is louder on the side of the source", () => {
        const d = buildDemo();
        d.behindWall.stop();
        d.behind.stop();
        d.audio.update();
        const levels = stereoLevels(d.audio.render(4800));
        expect(levels.right).toBeGreaterThan(levels.left * 3);
        d.right.stop();
        const tone = d.audio.createTone(440, 1);
        d.audio.play(tone, { position: [-5, 0, 0], loop: true, minDistance: 2 });
        const left = stereoLevels(d.audio.render(4800));
        expect(left.left).toBeGreaterThan(left.right * 3);
    });

    it("turning the listener changes the bearing", () => {
        const d = buildDemo();
        d.audio.setListener([0, 0, 0], [1, 0, 0]);   // now looking along +x: the right source is straight ahead
        expect(Math.abs(d.right.info.bearing)).toBeLessThan(0.5);
    });

    it("a sound that ended is freed", () => {
        const audio = new AudioSystem({ device: false });
        const blip = audio.createTone(880, 0.05);
        audio.play(blip);
        expect(audio.active).toBe(1);
        audio.render(48000 / 4);
        audio.update();
        expect(audio.active).toBe(0);
    });
});
