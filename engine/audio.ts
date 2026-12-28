// Audio: sounds, sources with 3D position, distance attenuation, panning and occlusion by geometry.
//
//   const audio = new AudioSystem({ physics });                  // physics: walls between source and listener muffle the sound
//   const step = audio.load("sounds/step.wav");                  // wav, mp3, flac or ogg (project path)
//   const boom = audio.createTone(110, 0.5);                     // or synthesize one
//   audio.play(step, { position: enemy.position.toArray() });    // 3D: pan, attenuation and occlusion follow the geometry
//   onFrame(() => { audio.follow(camera); audio.update(); });    // listener = camera
//
// The mixer values of every source (bearing, elevation, distance, attenuation, occlusion, gain, pan) are available as `source.info`
// and can be written to the log with `audio.logSources()`, so a test or an AI can check that the sound agrees with the scene.
// Buses: every source plays on a bus ("music", "sfx" (default), "voice" or your own). `audio.bus("music").volume = 0.5` scales everything on it, `muted`, `fade()`,
// `audio.duck(...)` lowers one bus while another plays, and `bus.reverb`/`audio.reverbZone(...)` add a (deterministic) room reverb to a bus.
// Without a sound card (`device: false`, the default in deterministic runs) nothing is audible; `audio.render(frames)` returns the mix.

import { native } from "nova-native";
import type { SourceInfo } from "nova-native";
import { isDeterministic } from "./app";
import { NovaError } from "./errors";
import { exists, writeFile } from "./fs";
import type { Physics, Vec3 } from "./physics";
import type { Camera } from "./scene";
import { trackAsset } from "./assets/hot";

/** Options of `AudioSystem`: sound device, physics world used for occlusion, occluding layers. */
export interface AudioOptions {
    /** Play through the default sound device (default: not in deterministic runs, which are silent). */
    device?: boolean;
    /** Physics world for sound occlusion (声音遮挡). Its walls can muffle spatial sources on AudioSystem.update. */
    physics?: Physics;
    /** Layers that block sound (a Physics layer bit mask; default all). */
    occlusionMask?: number;
}

/** Options of `AudioSystem.play`: volume, pitch, looping, position (makes it spatial), distance range, rolloff and a name for the log. */
export interface SoundPlayOptions {
    volume?: number;
    /** Per-play pitch and playback speed multiplier (音调和播放速度), default 1. */
    pitch?: number;
    /** Repeat the entire sound (循环播放) from the start, default false.
     * @effect 一段声音播完后从头循环播放。Loop the sound from the beginning when it ends.
     */
    loop?: boolean;
    /** World position in metres for spatial sound (空间方向、声源定位), panned toward the left or right ear relative to the listener. */
    position?: Vec3;
    /** Full volume within this distance (default 1 m). */
    minDistance?: number;
    /** Silent beyond this distance (default 50 m). */
    maxDistance?: number;
    /** Distance attenuation of spatial sound (空间距离衰减，声音越远越弱). 1 = inverse distance (default); larger values fade faster. */
    rolloff?: number;
    /** Name used in logs. */
    name?: string;
    /** The mixer bus the source plays on (name or `AudioBus`; default "sfx"). Built in: "master", "music", "sfx", "voice". */
    bus?: string | AudioBus;
}

/** Reverb settings of a bus or zone. */
export interface ReverbSettings {
    /** 0..1: how much reverberated signal is added to the dry sound (0 = none, 0.3 = a medium room). */
    wet: number;
    /** 0..1: room size, i.e. decay time (default 0.5, about 1.5 s; 0.9 a cathedral). */
    room?: number;
    /** 0..1: how fast high frequencies die in the tail (default 0.5). */
    damping?: number;
}

/** Options of `AudioSystem.duck`: which bus is lowered, which bus triggers it and how fast. */
export interface DuckOptions {
    /** The bus that is lowered (name or bus), for example "music". */
    bus: string | AudioBus;
    /** The bus whose sources trigger the ducking, for example "voice": while anything plays on it the target is lowered. */
    when: string | AudioBus;
    /** Linear gain of the lowered bus while ducking (default 0.3). */
    gain?: number;
    /** Seconds to go down (default 0.05). */
    attack?: number;
    /** Seconds to come back up (default 0.5). */
    release?: number;
}

/** Options of `AudioSystem.reverbZone`: a sphere (`radius`) or box (`size`) around `center` in which the listener hears the reverb on `bus`. */
export interface ReverbZoneOptions extends ReverbSettings {
    /** Centre of the zone in metres. */
    center: Vec3;
    /** Sphere radius in metres (default 5 when `size` is not given). */
    radius?: number;
    /** Box extents (width, height, depth) in metres, axis aligned. */
    size?: Vec3;
    /** Width in metres of the soft edge inside the zone border: the reverb fades in over it (default 1). */
    blend?: number;
    /** The bus that gets the reverb (default "sfx"). */
    bus?: string | AudioBus;
    /** Seconds the reverb takes to fade in and out when the listener crosses the border (default 0.3). */
    fade?: number;
}

/**
 * A mixer bus: a group of sources with a shared volume, mute and reverb. Get one with `audio.bus(name)`.
 *
 * @example
 * const music = audio.bus("music");
 * music.volume = 0.5;          // everything on the music bus at half level
 * music.muted = true;          // silent; the volume is kept for later
 * audio.bus("sfx").reverb = { wet: 0.25, room: 0.6 };   // a fixed room reverb on the effects bus
 */
export class AudioBus {
    private vol = 1;
    private mute = false;
    private duckGain = 1;
    private rev: ReverbSettings | null = null;
    private zoneRev: ReverbSettings | null = null;
    private sent = { wet: 0, room: -1, damping: -1 };
    constructor(readonly system: AudioSystem, readonly name: string, readonly handle: number, readonly parent: AudioBus | null) {}

    /** Shared bus volume (总线音量) for a group such as background music (背景音乐) or sound effects.
     * Linear gain, 1 unchanged, 0 silent, with a 20 ms ramp. Route sources via {@link SoundPlayOptions.bus}.
     * @example audio.bus("music").volume = 0.5; // Make the soundtrack quieter without changing the effects bus. */
    get volume(): number { return this.vol; }
    set volume(v: number) { this.fade(v, 0.02); }
    /** Silences the bus without losing its volume.
     *
     * @effect 静音时整组声音消失，解除静音后按保留的音量播放。Muting silences the whole group, and unmuting brings it back at the saved volume.
     */
    get muted(): boolean { return this.mute; }
    set muted(m: boolean) { this.mute = m; this.apply(0.02); }
    /** Ramp audio bus gain (总线增益渐变) linearly to `volume` over `seconds`.
     *
     * @effect 整组声音在指定时间内逐渐变响或变轻，目标音量为零时淡出至无声。The group grows louder or quieter over the chosen duration, fading to silence if the target is zero.
     * @example audio.bus("music").fade(0, 2); // Two-second fade for the music group. */
    fade(volume: number, seconds: number): void {
        if (![volume, seconds].every(v => Number.isFinite(Math.fround(v)))) throw new RangeError(`bus ${this.name} needs finite volume and fade duration`);
        this.vol = Math.max(0, volume);
        this.apply(seconds);
    }
    /** The gain the mixer is moving to: volume x mute x ducking (the parent buses multiply on top). */
    get gain(): number { return this.mute ? 0 : this.vol * this.duckGain; }
    /** Number of sources playing on this bus and its child buses. */
    get active(): number { return native.audioBusActive(this.handle); }
    /** Fixed room reverb (房间混响) on this bus. Set null to remove it. Reverb zones add to it while the listener is inside them. */
    get reverb(): ReverbSettings | null { return this.rev; }
    set reverb(r: ReverbSettings | null) { this.rev = r; this.applyReverb(0.25); }

    /** @internal */
    apply(rampSeconds: number): void { native.audioSetBusGain(this.handle, this.gain, rampSeconds); }
    /** @internal */
    setDuck(gain: number, rampSeconds: number): void { this.duckGain = gain; this.apply(rampSeconds); }
    /** @internal: the reverb of the zone the listener is in (null outside every zone). */
    setZoneReverb(r: ReverbSettings | null, fadeSeconds: number): void { this.zoneRev = r; this.applyReverb(fadeSeconds); }
    private applyReverb(rampSeconds: number): void {
        const base = this.rev ?? { wet: 0 };
        const z = this.zoneRev;
        // The louder of the fixed reverb and the zone reverb sets the room character.
        const r = z && z.wet > base.wet ? z : base;
        const wet = Math.max(base.wet, z?.wet ?? 0);
        const room = r.room ?? 0.5, damping = r.damping ?? 0.5;
        if (wet === this.sent.wet && (wet === 0 || (room === this.sent.room && damping === this.sent.damping))) return;
        this.sent = { wet, room, damping };
        native.audioSetBusReverb(this.handle, { wet, room, damping, rampSeconds });
    }
}

/**
 * A reverb zone created by `AudioSystem.reverbZone`.
 *
 * @example
 * const zone = audio.reverbZone({ center: [0, 0, 0], size: [10, 4, 10], wet: 0.4 });
 * console.log(zone.weightAt([0, 1, 0]));   // 1 inside
 * zone.remove();
 */
export class ReverbZone {
    constructor(readonly options: ReverbZoneOptions, readonly bus: AudioBus, private readonly system: AudioSystem) {}
    /** How much of the zone's reverb applies at `p` (0 outside, 1 deeper than `blend` metres inside). */
    weightAt(p: Vec3): number {
        const o = this.options;
        const blend = Math.max(1e-3, o.blend ?? 1);
        let depth: number;   // distance inside the border in metres (negative outside)
        if (o.size) {
            const size = o.size;
            depth = Math.min(...[0, 1, 2].map((i) => size[i]! / 2 - Math.abs(p[i]! - o.center[i]!)));
        } else {
            depth = (o.radius ?? 5) - Math.hypot(p[0] - o.center[0], p[1] - o.center[1], p[2] - o.center[2]);
        }
        return Math.max(0, Math.min(1, depth / blend));
    }
    /** Deletes the zone; the bus reverb fades out at the next `update()`. */
    remove(): void { this.system["zones"].delete(this); }
}

/** A decoded or synthesized sound. */
export class Sound {
    /** Length in seconds (changes when the file the sound was loaded from is replaced on disk). */
    duration: number;
    constructor(readonly id: number, readonly name: string, duration: number) {
        this.duration = duration;
    }
}

/** A playing sound.
 * @example const source: AudioSource = audio.play(sound);
 */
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
        native.audioSetPosition(this.handle, p);
        this.pos = p;
    }
    /** Adjust one playing source's volume (单个音源音量). Linear gain, not a loudness measurement.
     * For background music assigned to the music bus, {@link AudioBus.volume} controls the whole group.
     * @effect 调小正在播放的声音而不影响其他声源。Turn down a single playing sound without affecting the others.
     * @example const source = audio.play(sound, { bus: "music" }); source.volume = 0.5;
     */
    get volume(): number { return this.info.volume; }
    set volume(v: number) { native.audioSetVolume(this.handle, v); }
    /** Actual source playback speed multiplier. */
    get pitch(): number { return this.info.pitch; }
    set pitch(v: number) { native.audioSetPitch(this.handle, v); }
    /** The values the mixer applies right now. */
    get info(): Required<SourceInfo> {
        const i = native.audioSourceInfo(this.handle);
        return {
            volume: i.volume ?? 1, pitch: i.pitch ?? 1, playing: !!i.playing, bearing: i.bearing ?? 0, elevation: i.elevation ?? 0, distance: i.distance ?? 0, attenuation: i.attenuation ?? 1,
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
    private static latest?: AudioSystem;
    private mixed = 0;

    /** Last initialized process mixer, or undefined before initialization. Example: `AudioSystem.current?.hasDevice`. */
    static get current(): AudioSystem | undefined { return AudioSystem.latest; }

    /** Sample frames returned by this instance's render() calls. Excludes device output and recorder fill.
     * Example: `audio.renderedFrames / audio.sampleRate` (seconds). */
    get renderedFrames(): number { return this.mixed; }

    readonly sampleRate = 48000;
    private readonly physics: Physics | undefined;
    private readonly occlusionMask: number | undefined;
    private readonly sources = new Set<AudioSource>();
    private listenerPos: Vec3 = [0, 0, 0];
    private camera: Camera | null = null;
    private readonly buses = new Map<string, AudioBus>();
    private readonly zones = new Set<ReverbZone>();
    private readonly zoneBuses = new Set<AudioBus>();
    private readonly ducks: Array<{ target: AudioBus; trigger: AudioBus; gain: number; attack: number; release: number; ducking: boolean }> = [];

    constructor(options: AudioOptions = {}) {
        this.physics = options.physics;
        this.occlusionMask = options.occlusionMask;
        native.audioInit({ device: options.device ?? !isDeterministic, sampleRate: this.sampleRate });
        AudioSystem.latest = this;
        const master = new AudioBus(this, "master", 0, null);
        this.buses.set("master", master);
        for (const [i, name] of ["music", "sfx", "voice"].entries()) this.buses.set(name, new AudioBus(this, name, i + 1, master));
    }

    /**
     * The mixer bus with this name; a new name creates a bus under `options.parent` (default "master"). Built in: "master", "music", "sfx" (what `play` uses
     * by default), "voice". `volume`, `muted`, `fade()`, `reverb` of a bus apply to every source on it and on its child buses.
     *
     * @example
     * audio.bus("music").volume = 0.5;
     * const steps = audio.bus("footsteps", { parent: "sfx" });   // a sub-bus: follows the sfx volume as well
     * audio.play(step, { bus: steps });
     */
    bus(name: string, options: { parent?: string | AudioBus } = {}): AudioBus {
        let b = this.buses.get(name);
        if (b) return b;
        const parent = options.parent !== undefined ? this.resolveBus(options.parent) : this.buses.get("master")!;
        b = new AudioBus(this, name, native.audioBus(name, parent.handle), parent);
        this.buses.set(name, b);
        return b;
    }
    private resolveBus(bus: string | AudioBus): AudioBus { return typeof bus === "string" ? this.bus(bus) : bus; }

    /**
     * Duck a bus while another plays (自动压低音量). Background music can dip during voice playback and recover on release. `when` triggers `bus` to drop to `gain` over `attack` seconds and recover over `release` seconds. Evaluated in `update()`.
     * @returns a function that removes the rule.
     *
     * @effect 用对白控制配乐音量时，人声响起后配乐自动变轻，对白结束后逐渐恢复。When dialogue controls the music level, the music dips as speech begins and rises again when it ends.
     * @example
     * audio.duck({ bus: "music", when: "voice", gain: 0.3, attack: 0.05, release: 0.6 });   // music dips under dialogue
     */
    duck(options: DuckOptions): () => void {
        const rule = {
            target: this.resolveBus(options.bus), trigger: this.resolveBus(options.when), gain: options.gain ?? 0.3,
            attack: options.attack ?? 0.05, release: options.release ?? 0.5, ducking: false,
        };
        this.ducks.push(rule);
        return () => {
            const i = this.ducks.indexOf(rule);
            if (i >= 0) this.ducks.splice(i, 1);
            if (rule.ducking) this.applyDuck(rule.target, rule.release);
        };
    }
    private applyDuck(target: AudioBus, ramp: number): void {
        let g = 1;
        for (const d of this.ducks) if (d.target === target && d.ducking) g = Math.min(g, d.gain);
        target.setDuck(g, ramp);
    }

    /**
     * A spatial reverb zone (声场区域，进出时混响渐变). While the listener is inside the sphere (`radius`) or box (`size`) around `center`, the bus (default "sfx") gets a reverb of `wet`/`room`/`damping`
     * that fades in over `blend` metres at the border. Evaluated in `update()` from the listener position. A cave, a hall or a tunnel is one zone.
     *
     * @effect 走进区域时，指定的一组声音逐渐带上回响，走出后回响淡去。As the listener enters the area, the selected sounds gradually gain a reverberant tail that fades on exit.
     * @example
     * const cave = audio.reverbZone({ center: [0, 0, 0], radius: 8, wet: 0.35, room: 0.8, bus: "sfx" });
     * // ...later: cave.remove();
     */
    reverbZone(options: ReverbZoneOptions): ReverbZone {
        const zone = new ReverbZone(options, this.resolveBus(options.bus ?? "sfx"), this);
        this.zones.add(zone);
        this.zoneBuses.add(zone.bus);
        return zone;
    }
    private updateZones(): void {
        const best = new Map<AudioBus, { wet: number; zone: ReverbZone }>();
        for (const z of this.zones) {
            const wet = z.options.wet * z.weightAt(this.listenerPos);
            const cur = best.get(z.bus);
            if (!cur || wet > cur.wet) best.set(z.bus, { wet, zone: z });
        }
        for (const b of this.zoneBuses) {
            const c = best.get(b);
            if (c && c.wet > 0) b.setZoneReverb({ wet: c.wet, room: c.zone.options.room, damping: c.zone.options.damping }, c.zone.options.fade ?? 0.3);
            else b.setZoneReverb(null, c?.zone.options.fade ?? 0.3);
        }
    }

    /** True when sound reaches a sound card. */
    get hasDevice(): boolean { return native.audioHasDevice(); }

    private masterVolume = 1;
    /** Master volume (1 = unchanged). */
    get volume(): number { return this.masterVolume; }
    set volume(v: number) { native.audioSetMasterVolume(v); this.masterVolume = Math.max(0, Math.fround(v)); }

    /** Synthesizes a sine tone of `frequency` Hz and `seconds` length with a short fade in and out (mono). */
    createTone(frequency: number, seconds: number, name = `tone ${frequency} Hz`): Sound {
        const n = Math.max(1, Math.round(seconds * this.sampleRate));
        const fade = Math.min(n >> 1, Math.round(0.005 * this.sampleRate));
        const samples = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const env = Math.min(1, i / Math.max(1, fade), (n - 1 - i) / Math.max(1, fade));
            samples[i] = 0.5 * env * Math.sin((2 * Math.PI * frequency * i) / this.sampleRate);
        }
        return this.createSound(samples, this.sampleRate, 1, name);
    }

    /** Creates a sound from interleaved samples (-1..1). Float32Array views copy directly into native storage. */
    createSound(samples: ArrayLike<number>, sampleRate: number, channels: number, name = "sound"): Sound {
        const pcm = samples instanceof Float32Array || Array.isArray(samples) ? samples : Array.from(samples);
        const id = native.audioCreateSound(pcm, sampleRate, channels, name);
        return new Sound(id, name, samples.length / channels / sampleRate);
    }

    /** Loads a wav, mp3, flac or ogg file of the project. */
    load(path: string): Sound {
        const id = native.audioLoadSound(native.fsRead(path), path);
        const sound = new Sound(id, path, native.audioSoundDuration(id));
        // Asset hot reload: when the file changes on disk the same sound handle gets the new samples (sources that are playing finish with the old ones).
        trackAsset("audio", path, [], sound, (s) => { s.duration = native.audioReplaceSound(s.id, native.fsRead(path), path); });
        return sound;
    }

    /** Starts a sound. With `position` the source is spatial (pan, distance, occlusion); without it plays flat.
     *
     * @effect 触发时播放一段声音，默认只响一次。可指定声源位置。Play a sound once by default, optionally from a position in space.
     */
    play(sound: Sound, options: SoundPlayOptions = {}): AudioSource {
        const spatial = options.position !== undefined;
        const handle = native.audioPlay({
            sound: sound.id, volume: options.volume ?? 1, pitch: options.pitch ?? 1, loop: options.loop ?? false, spatial,
            position: options.position ?? [0, 0, 0], minDistance: options.minDistance ?? 1, maxDistance: options.maxDistance ?? 50, rolloff: options.rolloff ?? 1,
            bus: this.resolveBus(options.bus ?? "sfx").handle,
        });
        const source = new AudioSource(this, handle, options.name ?? sound.name, options.position ?? null, spatial);
        this.sources.add(source);
        if (spatial) this.updateOcclusion(source);
        return source;
    }

    /** Set the listener pose (听者位置和朝向) in world space, with forward and up directions. */
    setListener(position: Vec3, forward: Vec3 = [0, 0, -1], up: Vec3 = [0, 1, 0]): void {
        native.audioSetListener({ position, forward, up });
        this.listenerPos = position;
    }

    /** Hear spatial audio from the camera (听者跟随镜头). `update()` applies its pose. Pass null to stop following.
     *
     * @effect 听者跟随镜头时，即使声源静止，转动视角也会改变声音传来的方向。With the listener following the camera, turning the view changes where a stationary sound seems to come from.
     */
    follow(camera: Camera | null): void { this.camera = camera; }

    /** Occlusion [0,1] along a world segment, using the same geometry and mask as the mixer.
     * Supply any listener, including one unrelated to the camera. No physics means no blockers.
     * Replace this method on the instance to share a custom solver between gameplay and mixing.
     * @example const obstruction = audio.occlusionAt(position, listener);
     */
    occlusionAt(position: Vec3, listener: Vec3 = this.listenerPos): number {
        if (!this.physics) return 0;
        const distance = Math.hypot(position[0]-listener[0], position[1]-listener[1], position[2]-listener[2]);
        if (distance < 0.1) return 0;
        const options = this.occlusionMask === undefined ? {} : { layerMask: this.occlusionMask };
        let blockers = 0;
        for (const hit of this.physics.segmentHits(listener, position, options)) {
            if (hit.distance >= distance - 0.05) break;
            if (++blockers === 2) return 1;
        }
        return blockers * 0.6;
    }

    private updateOcclusion(source: AudioSource): void {
        if (source.position) native.audioSetOcclusion(source.handle, this.occlusionAt(source.position));
    }

    /** Once per frame: moves the listener to the camera, recomputes occlusion, frees finished sources. */
    update(): void {
        if (this.camera) {
            this.camera.updateWorldMatrix(true, false);
            const e = this.camera.matrixWorld.elements;
            this.setListener([e[12]!, e[13]!, e[14]!], [-e[8]!, -e[9]!, -e[10]!], [e[4]!, e[5]!, e[6]!]);
        }
        for (const s of [...this.sources]) {
            if (!s.playing) { this.sources.delete(s); continue; }
            if (s.spatial) this.updateOcclusion(s);
        }
        for (const d of this.ducks) {
            const on = d.trigger.active > 0;
            if (on === d.ducking) continue;
            d.ducking = on;
            this.applyDuck(d.target, on ? d.attack : d.release);
        }
        if (this.zoneBuses.size > 0) this.updateZones();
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
                source: s.name, handle: s.handle, volume: i.volume, pitch: i.pitch, bearing: +i.bearing.toFixed(1), elevation: +i.elevation.toFixed(1), distance: +i.distance.toFixed(2),
                attenuation: +i.attenuation.toFixed(3), occlusion: +i.occlusion.toFixed(2), gain: +i.gain.toFixed(3), pan: +i.pan.toFixed(3),
            })}`);
        }
    }

    /** Mixes a positive integer count of offline stereo frames interleaved L,R (under 4 GiB of PCM).
     * During `nova record` the native tap reuses these samples before any project postprocessing.
     * Render up to 800 frames per simulation step at 60 Hz. The recorder
     * fills any remainder. Inspect audio_usage.capture_fill_frames, or pass audio=0 for independent clocks. */
    render(frames: number): Float32Array {
        if (!Number.isInteger(frames) || frames < 1 || frames * 2 * Float32Array.BYTES_PER_ELEMENT > 0xffffffff) {
            throw new NovaError("NV-AUDIO-0001", `AudioSystem.render requires positive integer frames and under 4 GiB of stereo PCM, got ${frames}`);
        }
        const out = new Float32Array(frames * 2);
        const n = native.audioRender(frames, out);
        this.mixed += n;
        return out.subarray(0, n * 2);
    }

    /** Advances the offline mixer once like {@link render}, keeping the stereo format with the editable samples.
     * @example writeWav(".nova/mix.wav", () => audio.renderPcm(4800)); */
    renderPcm(frames: number): PcmAudio {
        return { samples: this.render(frames), sampleRate: this.sampleRate, channels: 2 };
    }
}

/** Editable PCM for {@link encodeWav} and {@link writeWav}. One frame contains one sample per channel. */
export interface PcmAudio {
    /** Mono or interleaved L,R samples. PCM16 export requires finite values in [-1, 1]. */
    samples: Float32Array;
    /** Frames per second (Hz). Nova sound files support integers from 8000 to 384000. */
    sampleRate: number;
    /** 1 for mono, 2 for stereo. */
    channels: 1 | 2;
}

/** Existing WAV files are protected unless the caller explicitly requests replacement. */
export interface WavWriteOptions {
    /** Replace the destination after successful encoding. Default false. */
    overwrite?: boolean;
}

/** The actual file written by {@link writeWav}. Frame count and duration use the supplied PCM view. */
export interface WavFile {
    path: string;
    sampleRate: number;
    channels: 1 | 2;
    frames: number;
    seconds: number;
    /** Total bytes including the 44-byte RIFF header. */
    byteLength: number;
}

/** Encodes mono or stereo PCM as little-endian signed PCM16 WAV bytes without writing a file.
 * Rounds sample × 32768 to the nearest integer (+1 maps to 32767). No gain, resampling or dither.
 * NV-AUDIO-0001 rejects incomplete or empty frames, nonfinite values and peaks outside [-1, 1].
 * Allocates 44 + 2 × samples.length bytes in addition to the input. RIFF sizes must fit uint32.
 * @example const bytes = encodeWav(synth.renderPcm(node, 0.25));
 */
export function encodeWav(pcm: PcmAudio): Uint8Array {
    const fail = (reason: string): never => { throw new NovaError("NV-AUDIO-0001", "encodeWav " + reason); };
    const { samples, sampleRate, channels } = pcm ?? {};
    if (!(samples instanceof Float32Array)) return fail("requires Float32Array samples");
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
        return fail(`requires an integer sampleRate of 8000..384000 Hz, got ${sampleRate}`);
    }
    if (channels !== 1 && channels !== 2) return fail(`requires channels 1 (mono) or 2 (stereo), got ${channels}`);
    if (!samples.length || samples.length % channels) return fail(`requires complete frames, got ${samples.length} samples for ${channels} channels`);
    const size = samples.length * 2;
    if (36 + size > 0xffffffff) return fail("exceeds the 32-bit RIFF size limit");
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(44 + size); } catch { return fail(`cannot allocate ${44 + size} bytes`); }
    const view = new DataView(bytes.buffer);
    const tag = (offset: number, text: string): void => {
        for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
    };
    tag(0, "RIFF");
    view.setUint32(4, 36 + size, true);
    tag(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // WAVE_FORMAT_PCM
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    tag(36, "data");
    view.setUint32(40, size, true);
    for (let i = 0; i < samples.length; i++) {
        const value = samples[i]!;
        if (!Number.isFinite(value) || Math.abs(value) > 1) return fail(`samples[${i}] is ${value}, expected a finite value in [-1, 1]`);
        view.setInt16(44 + 2 * i, Math.min(32767, Math.round(value * 32768)), true);
    }
    return bytes;
}

/** Writes a standalone PCM16 WAV (单独导出音频) under `.nova/` or `saves/` via the project file system.
 * Pass edited samples or a producer called once after the destination check. See {@link encodeWav} for limits.
 * Refuses existing files unless `overwrite` is true. Publication also refuses a concurrent writer. A late I/O error cannot rewind the producer.
 * @example
 * const pcm = synth.renderPcm(node, 0.25);
 * pcm.samples = convolve(pcm.samples, impulse);
 * const file = writeWav("saves/take.wav", pcm);
 */
export function writeWav(path: string, source: PcmAudio | (() => PcmAudio), options: WavWriteOptions = {}): WavFile {
    const fail = (reason: string): never => { throw new NovaError("NV-IO-0001", `writeWav '${path}' ${reason}`); };
    if (typeof path !== "string" || !/\.wav$/i.test(path) || /[\x00-\x1f<>:"|?*]/.test(path)) return fail("requires a .wav file path");
    const parts = path.split(/[\\/]/);
    if ((parts[0] !== ".nova" && parts[0] !== "saves") || parts.some(p => !p || /[. ]$/.test(p))) {
        throw new NovaError("NV-ASSET-0002", `writeWav '${path}' requires a relative path under .nova/ or saves/ without traversal`);
    }
    if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(k => k !== "overwrite") ||
        (options.overwrite !== undefined && typeof options.overwrite !== "boolean")) {
        return fail("accepts only a boolean overwrite option");
    }
    const overwrite = options.overwrite === true;
    if (!overwrite && exists(path)) fail("already exists. Choose another path or pass { overwrite: true }");
    const { samples, sampleRate, channels } = (typeof source === "function" ? source() : source) ?? {};
    const bytes = encodeWav({ samples, sampleRate, channels });
    writeFile(path, bytes, { overwrite });
    const frames = samples.length / channels;
    return { path, sampleRate, channels, frames, seconds: frames / sampleRate, byteLength: bytes.length };
}

/** Root-mean-square level of the left and right channel of interleaved stereo samples (tests and tools).
 * @example const levels = stereoLevels(new Float32Array([1, 0, 0, 1]));
 */
export function stereoLevels(samples: Float32Array): { left: number; right: number } {
    let l = 0, r = 0;
    const n = samples.length >> 1;
    for (let i = 0; i < n; i++) { l += samples[i * 2]! ** 2; r += samples[i * 2 + 1]! ** 2; }
    return { left: Math.sqrt(l / Math.max(1, n)), right: Math.sqrt(r / Math.max(1, n)) };
}
