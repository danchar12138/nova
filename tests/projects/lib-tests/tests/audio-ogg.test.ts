// OGG Vorbis files decode (stb_vorbis) next to wav, mp3 and flac.
import { AudioSystem } from "nova";
import { describe, expect, it } from "nova/test";

describe("audio", () => {
    it("loads an ogg file", () => {
        const audio = new AudioSystem();
        const sound = audio.load("tone48k.ogg");
        expect(sound.duration).toBeGreaterThan(0.5);
    });
});
