// Audio (PLAN section 12.9): sounds, sources with 3D position, distance attenuation, panning and occlusion by geometry.
//
//   const audio = new AudioSystem({ physics });                  // physics: walls between source and listener muffle the sound
//   const step = audio.load("sounds/step.wav");                  // wav, mp3, flac or ogg (project path)
//   const boom = audio.createTone(110, 0.5);                     // or synthesize one
//   audio.play(step, { position: enemy.position.toArray() });    // 3D: pan, attenuation and occlusion follow the geometry
//   onFrame(() => { audio.follow(camera); audio.update(); });    // listener = camera
//
// The mixer values of every source (bearing, elevation, distance, attenuation, occlusion, gain, pan) are available as `source.info`
// and can be written to the log with `audio.logSources()`, so a test or an AI can check that the sound agrees with the scene.
// Without a sound card (`device: false`, the default in deterministic runs) nothing is audible; `audio.render(frames)` returns the mix.

import { native } from "nova-native";
import type { SourceInfo } from "nova-native";
import { isDeterministic } from "./app";
import type { Physics, Vec3 } from "./physics";
import type { Camera } from "./scene";

/** Options of `AudioSystem`: sound device, physics world used for occlusion, occluding layers. */
export interface AudioOptions {
    /** Play through the default sound device (default: not in deterministic runs, which are silent). */
    device?: boolean;
    /** A physics world: its geometry occludes spatial sources. */
    physics?: Physics;
    /** Layers that block sound (a Physics layer bit mask; default all). */
    occlusionMask?: number;
}

/** Options of `AudioSystem.play`: volume, pitch, looping, position (makes it spatial), distance range, rolloff and a name for the log. */
export interface SoundPlayOptions {
    volume?: number;
    pitch?: number;
    loop?: boolean;
    /** World position in metres; giving one makes the source spatial. */
    position?: Vec3;
    /** Full volume within this distance (default 1 m). */
    minDistance?: number;
    /** Silent beyond this distance (default 50 m). */
    maxDistance?: number;
    /** 1 = inverse distance (default); larger values fade faster. */
    rolloff?: number;
    /** Name used in logs. */
    name?: string;
}

/** A decoded or synthesized sound. */
export class Sound {
    constructor(readonly id: number, readonly name: string, readonly duration: number) {}
}

/** A playing sound. */
export class AudioSource {
    private stopped = false;
    private pos: Vec3 | null;
    constructor(readonly system: AudioSystem, readonly handle: number, readonly name: string, position: Vec3 | null, readonly spatial: boolean) {
        this.pos = position;
    }
    /** World position (spatial sources). */
    get position(): Vec3 | null { return this.pos; }
    set position(p: Vec3 | null) {
        if (!p) return;
        this.pos = p;
        native.audioSetPosition(this.handle, p);
    }
    set volume(v: number) { native.audioSetVolume(this.handle, v); }
    set pitch(v: number) { native.audioSetPitch(this.handle, v); }
    /** The values the mixer applies right now. */
    get info(): Required<SourceInfo> {
        const i = native.audioSourceInfo(this.handle);
        return {
            playing: !!i.playing, bearing: i.bearing ?? 0, elevation: i.elevation ?? 0, distance: i.distance ?? 0, attenuation: i.attenuation ?? 1,
            occlusion: i.occlusion ?? 0, gain: i.gain ?? 1, pan: i.pan ?? 0,
        };
    }
    get playing(): boolean {
        try { return !this.stopped && !!native.audioSourceInfo(this.handle).playing; } catch { return false; }
    }
    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        try { native.audioStop(this.handle); } catch { /* already finished */ }
        this.system["sources"].delete(this);
    }
}

/** The audio engine of an application: one per process. */
export class AudioSystem {
    readonly sampleRate = 48000;
    private readonly physics: Physics | undefined;
    private readonly occlusionMask: number | undefined;
    private readonly sources = new Set<AudioSource>();
    private listenerPos: Vec3 = [0, 0, 0];
    private camera: Camera | null = null;

    constructor(options: AudioOptions = {}) {
        this.physics = options.physics;
        this.occlusionMask = options.occlusionMask;
        native.audioInit({ device: options.device ?? !isDeterministic, sampleRate: this.sampleRate });
    }

    /** True when sound reaches a sound card. */
    get hasDevice(): boolean { return native.audioHasDevice(); }

    /** Master volume (1 = unchanged). */
    set volume(v: number) { native.audioSetMasterVolume(v); }

    /** Synthesizes a sine tone of `frequency` Hz and `seconds` length with a short fade in and out (mono). */
    createTone(frequency: number, seconds: number, name = `tone ${frequency} Hz`): Sound {
        const n = Math.max(1, Math.round(seconds * this.sampleRate));
        const fade = Math.min(n >> 1, Math.round(0.005 * this.sampleRate));
        const samples = new Array<number>(n);
        for (let i = 0; i < n; i++) {
            const env = Math.min(1, i / Math.max(1, fade), (n - 1 - i) / Math.max(1, fade));
            samples[i] = 0.5 * env * Math.sin((2 * Math.PI * frequency * i) / this.sampleRate);
        }
        return this.createSound(samples, this.sampleRate, 1, name);
    }

    /** Creates a sound from interleaved samples (-1..1). */
    createSound(samples: ArrayLike<number>, sampleRate: number, channels: number, name = "sound"): Sound {
        const id = native.audioCreateSound(Array.from(samples), sampleRate, channels, name);
        return new Sound(id, name, samples.length / channels / sampleRate);
    }

    /** Loads a wav, mp3, flac or ogg file of the project. */
    load(path: string): Sound {
        const id = native.audioLoadSound(native.fsRead(path), path);
        return new Sound(id, path, native.audioSoundDuration(id));
    }

    /** Starts a sound. With `position` the source is spatial (pan, distance, occlusion); without it plays flat. */
    play(sound: Sound, options: SoundPlayOptions = {}): AudioSource {
        const spatial = options.position !== undefined;
        const handle = native.audioPlay({
            sound: sound.id, volume: options.volume ?? 1, pitch: options.pitch ?? 1, loop: options.loop ?? false, spatial,
            position: options.position ?? [0, 0, 0], minDistance: options.minDistance ?? 1, maxDistance: options.maxDistance ?? 50, rolloff: options.rolloff ?? 1,
        });
        const source = new AudioSource(this, handle, options.name ?? sound.name, options.position ?? null, spatial);
        this.sources.add(source);
        if (spatial) this.updateOcclusion(source);
        return source;
    }

    /** Sets the listener: position, the direction it looks in, and up. */
    setListener(position: Vec3, forward: Vec3 = [0, 0, -1], up: Vec3 = [0, 1, 0]): void {
        this.listenerPos = position;
        native.audioSetListener({ position, forward, up });
    }

    /** Makes the camera the listener (updated every `update()`). */
    follow(camera: Camera | null): void { this.camera = camera; }

    private updateOcclusion(source: AudioSource): void {
        const p = source.position;
        const physics = this.physics;
        if (!physics || !p) return;
        const l = this.listenerPos;
        const d: Vec3 = [p[0] - l[0], p[1] - l[1], p[2] - l[2]];
        const dist = Math.hypot(d[0], d[1], d[2]);
        if (dist < 0.1) { native.audioSetOcclusion(source.handle, 0); return; }
        const dir: Vec3 = [d[0] / dist, d[1] / dist, d[2] / dist];
        // Count the surfaces between listener and source (up to 4); each blocks 60 %.
        let travelled = 0, blockers = 0;
        let origin: Vec3 = l;
        while (blockers < 4) {
            const hit = physics.raycast(origin, dir, dist - travelled - 0.05, this.occlusionMask !== undefined ? { layerMask: this.occlusionMask } : {});
            if (!hit) break;
            blockers++;
            travelled += hit.distance + 0.02;
            origin = [l[0] + dir[0] * travelled, l[1] + dir[1] * travelled, l[2] + dir[2] * travelled];
        }
        native.audioSetOcclusion(source.handle, Math.min(1, blockers * 0.6));
    }

    /** Once per frame: moves the listener to the camera, recomputes occlusion, frees finished sources. */
    update(): void {
        if (this.camera) {
            this.camera.updateMatrixWorld();
            const e = this.camera.matrixWorld.elements;
            this.setListener([e[12]!, e[13]!, e[14]!], [-e[8]!, -e[9]!, -e[10]!], [e[4]!, e[5]!, e[6]!]);
        }
        for (const s of [...this.sources]) {
            if (!s.playing) { this.sources.delete(s); continue; }
            if (s.spatial) this.updateOcclusion(s);
        }
        native.audioUpdate();
    }

    /** The playing sources (for debug views). */
    get playingSources(): AudioSource[] { return [...this.sources].filter((s) => s.playing); }
    /** Listener position of the last update. */
    get listenerPosition(): Vec3 { return this.listenerPos; }

    /** Number of sources that are playing. */
    get active(): number { return native.audioActive(); }

    /** Writes the mixer values of every playing source to the log (one JSON line each, prefix `[audio]`). */
    logSources(): void {
        for (const s of this.sources) {
            if (!s.playing) continue;
            const i = s.info;
            console.log(`[audio] ${JSON.stringify({
                source: s.name, bearing: +i.bearing.toFixed(1), elevation: +i.elevation.toFixed(1), distance: +i.distance.toFixed(2),
                attenuation: +i.attenuation.toFixed(3), occlusion: +i.occlusion.toFixed(2), gain: +i.gain.toFixed(3), pan: +i.pan.toFixed(3),
            })}`);
        }
    }

    /** Without a sound card: mixes `frames` stereo frames and returns them interleaved (left, right, left, ...). */
    render(frames: number): Float32Array {
        const out = new Float32Array(frames * 2);
        const n = native.audioRender(frames, out);
        return out.subarray(0, n * 2);
    }
}

/** Root-mean-square level of the left and right channel of interleaved stereo samples (tests and tools). */
export function stereoLevels(samples: Float32Array): { left: number; right: number } {
    let l = 0, r = 0;
    const n = samples.length >> 1;
    for (let i = 0; i < n; i++) { l += samples[i * 2]! ** 2; r += samples[i * 2 + 1]! ** 2; }
    return { left: Math.sqrt(l / Math.max(1, n)), right: Math.sqrt(r / Math.max(1, n)) };
}
