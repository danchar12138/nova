// Application lifecycle: per-frame callbacks, a fixed-rate update and the game clock.
//
//   import { onStart, onFrame, onFixedUpdate, time } from "nova";
//   onFrame((dt) => { ... });   // dt in seconds
//
// The engine calls the callbacks on the game thread, once per frame, in the order: onStart (once), fixed updates,
// frame callbacks. While the game is paused (ctl time.pause) no callback runs. A callback that throws is logged with its TS source line; callbacks stay paused until the next
// successful hot reload.

import { native } from "nova-native";
import { time } from "./clock";
import { display } from "./display";
import "./debug";
import { beginInputFrame } from "./input";
import { deterministic } from "./random";
import { pollAssets } from "./assets/pending";
import { pollReadbacks } from "./gpu";

export { time, display };

/** Upper bound of fixed steps per frame; beyond it the simulation slows down instead of spiralling. */
const maxFixedStepsPerFrame = 8;

type FrameCallback = (dt: number) => void;

const startCallbacks: Array<() => void> = [];
const frameCallbacks = new Set<FrameCallback>();
const endCallbacks = new Set<FrameCallback>();
const fixedCallbacks = new Set<FrameCallback>();
let fixedAccumulator = 0;
let started = false;

// Resources created by an earlier version of the script (before a hot reload) are released after the new version had its
// first frame, so the picture never flickers; resources marked persist() survive.
const generation = native.gpuBeginGeneration();
let releasedOldGeneration = false;

/**
 * Ends the game after the current frame (the process exits with code 0). Use it for a Quit menu entry.
 *
 * @example
 * onFrame(() => { if (input.wasPressed("Escape")) quit(); });
 */
export function quit(): void {
    native.appQuit();
}

/**
 * Registers a callback that runs once, right before the first frame of this script version.
 *
 * @example
 * onStart(() => console.log("the first frame of this script version is about to run"));
 */
export function onStart(callback: () => void): void {
    if (started) queueMicrotask(callback);
    else startCallbacks.push(callback);
}

/**
 * Registers a per-frame callback. `dt` is the frame time in seconds.
 * @returns a function that removes the callback.
 */
export function onFrame(callback: FrameCallback): () => void {
    frameCallbacks.add(callback);
    return () => void frameCallbacks.delete(callback);
}

/**
 * Runs after all ordinary frame callbacks, before rendering. `dt` is in seconds.
 * Returns a function that removes the callback. Use this to sample a completed simulation step.
 * @example
 * const stop = onFrameEnd(() => console.log(time.frame));
 */
export function onFrameEnd(callback: FrameCallback): () => void {
    endCallbacks.add(callback);
    return () => void endCallbacks.delete(callback);
}

/**
 * Registers a fixed-rate callback (`time.fixedDelta`, 60 Hz by default). It runs zero or more times per frame so that
 * simulated time matches game time.
 * @returns a function that removes the callback.
 * @example const unsubscribe = onFixedUpdate(dt => { elapsed += dt; });
 */
export function onFixedUpdate(callback: FrameCallback): () => void {
    fixedCallbacks.add(callback);
    return () => void fixedCallbacks.delete(callback);
}

/**
 * Sets the fixed update rate in Hz (1..1000).
 *
 * @example
 * setFixedRate(120);   // onFixedUpdate callbacks now run 120 times per second (time.fixedDelta = 1 / 120)
 */
export function setFixedRate(hz: number): void {
    if (!(hz >= 1 && hz <= 1000)) throw new RangeError(`setFixedRate: hz must be between 1 and 1000, got ${hz}`);
    time.fixedDelta = 1 / hz;
}

/** Runs `callback` when this version of the script is replaced by a hot reload or the engine shuts down.
 * @example onDispose(() => renderer.dispose());
 */
export function onDispose(callback: () => void): void {
    import.meta.hot?.dispose(() => callback());
}

interface NovaHooks {
    resize(width: number, height: number): void;
    frame(dt: number, frame: number, inputJson: string): true;
}

const hooks = ((globalThis as unknown as { __nova?: Record<string, unknown> }).__nova ??= {});
Object.assign(hooks, {
    resize(width: number, height: number): void {
        if (width === display.width && height === display.height) return;
        Object.assign(display, { width, height });
        for (const callback of [...resizeCallbacks]) {
            if (resizeCallbacks.has(callback)) callback(width, height);
        }
    },
    frame(dt: number, frame: number, inputJson: string): true {
        time.delta = dt;
        time.elapsed += dt;
        time.frame = frame;
        pollReadbacks();
        pollAssets();
        beginInputFrame(inputJson);

        if (!started) {
            started = true;
            for (const callback of startCallbacks.splice(0)) callback();
        }

        fixedAccumulator += dt;
        let steps = 0;
        while (fixedAccumulator >= time.fixedDelta && steps < maxFixedStepsPerFrame) {
            for (const callback of [...fixedCallbacks]) callback(time.fixedDelta);
            fixedAccumulator -= time.fixedDelta;
            steps++;
        }
        if (steps === maxFixedStepsPerFrame) fixedAccumulator = 0;

        for (const callback of [...frameCallbacks]) callback(dt);
        if (endCallbacks.size) for (const callback of [...endCallbacks]) callback(dt);

        if (!releasedOldGeneration) {
            releasedOldGeneration = true;
            native.gpuReleaseBefore(generation);
        }
        return true; // Acknowledge the batch only after input listeners and frame callbacks returned.
    },
} satisfies NovaHooks);

/**
 * True when the engine runs in deterministic mode (`seed=`, `deterministic=1` or an input replay).
 *
 * @example
 * const rng = new Random(isDeterministic ? 1 : Date.now());   // a fixed seed under `seed=`, replays and `deterministic=1`
 */
export const isDeterministic: boolean = deterministic;

type ResizeCallback = (width: number, height: number) => void;
const resizeCallbacks = new Set<ResizeCallback>();

/** Runs on output size changes before frame input and timers. Returns an unsubscribe function.
 * Camera framing and custom targets belong to the project. Default presenting renderers follow automatically.
 * @example
 * const stop = onDisplayResize((w, h) => { camera.aspect = w / h; camera.updateProjectionMatrix(); });
 */
export function onDisplayResize(callback: ResizeCallback): () => void {
    resizeCallbacks.add(callback);
    return () => void resizeCallbacks.delete(callback);
}

/** Current client and desktop sizes in pixels. Unknown desktop dimensions are zero. See `windowState()`. */
export interface WindowState {
    readonly width: number;
    readonly height: number;
    /** SDL coordinates. Width and height above and Nova pointer coordinates already use physical pixels. */
    readonly logicalWidth: number;
    readonly logicalHeight: number;
    /** Session-local display identity. Scale and monitor can change without a pixel resize. Zero means unknown. */
    readonly displayId: number;
    /** Pixels per window unit. For UI use displayScale directly, never multiply by pixelDensity twice. */
    readonly pixelDensity: number;
    readonly displayScale: number;
    readonly contentScale: number;
    readonly desktopRefreshHz: number;
    readonly desktopWidth: number;
    readonly desktopHeight: number;
    readonly fullscreen: boolean;
    /** An accepted change has not yet been confirmed. */
    readonly pending: boolean;
    /** Last window error, or empty on success. A new accepted request clears it. */
    readonly error: string;
}

/**
 * Reads actual window state, or null in a headless run. `display` follows the frame being rendered and can lag this live observation.
 * @example
 * const w = windowState();
 * if (w?.error) console.warn(w.error);
 */
export function windowState(): WindowState | null {
    return JSON.parse(native.windowState());
}

/**
 * Requests desktop fullscreen (切换全屏) or restores the previous window. False when headless or already switching.
 * Confirm the result with `windowState()` on subsequent frames before saving it.
 *
 * @effect 切换成功后，窗口铺满桌面，退出全屏时恢复原来的窗口。A successful switch fills the desktop, and leaving fullscreen restores the previous window.
 * @example
 * if (input.wasPressed("F11")) requestFullscreen(!windowState()?.fullscreen);
 */
export function requestFullscreen(on: boolean): boolean {
    return native.windowFullscreen(on);
}

/** Request windowed client pixels (1..16384 each). False without a window, while switching or in fullscreen.
 * Confirm actual size and pending/error with windowState(). Reallocate drawing targets from display on frame,
 * not from the request. See {@link RenderSurface}. Offline recording dimensions use res=WxH independently.
 * @example if (!requestWindowSize(1600,900)) console.log(windowState());
 */
export function requestWindowSize(width: number, height: number): boolean {
    return native.windowResize(width,height);
}

type UpscalerName = "dlss" | "fsr" | "taa" | "off";
type UpscalerQuality = "dlaa" | "quality" | "balanced" | "performance" | "ultra";
const renderHost = ((native as unknown as { config?: { render?: Record<string, unknown> } }).config ?? {}).render ?? {};

/**
 * What the engine resolved at startup from `upscaler=`, `quality=`, `framegen=`, `reflex=` (or nova.json "render") and from the GPU:
 * `upscaler` is configuration only. Verify execution with graphics.get and display.present.trace. Direct present() adds no AA.
 */
export const renderConfig: {
    readonly upscaler: UpscalerName; readonly quality: UpscalerQuality; readonly frameGeneration: number; readonly reflex: boolean;
    /** True when DLSS ray reconstruction can run (an RTX GPU with DLSS running): request denoiser="rr" to use it. */
    readonly rayReconstruction: boolean;
    /** Render modes declared by graphics.modes. An empty list imposes no mode restriction. */
    readonly packageModes: readonly string[];
    /** True in source runs collecting shaders and assets for `nova package`. False in the game archive.
     * Prepare optional pipelines here or exercise dynamic states via package.record and verification replays.
     * @example if (renderConfig.packageRecording) prepareProjectPipelines(); */
    readonly packageRecording: boolean;
    /** `mode=` (raster, reference, pt, hybrid), `spp=` and `spf=` of the run, and nova.json's "render" section as written (`extra`). */
    readonly mode: string; readonly spp: number; readonly spf: number;
    /** `view=` of the run: the name of a camera position the project defines (benchmark scenes: "a", "b", "c"); empty when not given. */
    readonly view: string; readonly extra: Readonly<Record<string, unknown>>;
    /** HDR output encoding: "scrgb" (`hdr=on`: RGBA16F, linear Rec.709, 1.0 = 80 nits) or "pq" (`hdr=pq`: HDR10, ST.2084 PQ, Rec.2020). Only meaningful when `display.hdr`. */
    readonly hdrFormat: "scrgb" | "pq";
    /** Peak luminance in nits the display reports (DXGI `MaxLuminance`) when it is in HDR10 mode; 0 when unknown (HDR off, headless). */
    readonly displayPeakNits: number;
    /** The graphics adapter the engine runs on. */
    readonly adapter: { readonly name: string; readonly vendorId: number; readonly vramMB: number; readonly integrated: boolean; readonly software: boolean };
} = {
    upscaler: (renderHost.upscaler as UpscalerName | undefined) ?? "taa",
    quality: (renderHost.quality as UpscalerQuality | undefined) ?? "quality",
    frameGeneration: (renderHost.frameGeneration as number | undefined) ?? 1,
    reflex: !!renderHost.reflex,
    rayReconstruction: !!renderHost.rr,
    packageRecording: renderHost.packageRecording === true,
    packageModes: Object.freeze((renderHost.packageModes as string[] | undefined) ?? []),
    mode: (renderHost.mode as string | undefined) ?? "raster",
    spp: (renderHost.spp as number | undefined) ?? 0,
    spf: (renderHost.spf as number | undefined) ?? 0,
    view: (renderHost.view as string | undefined) ?? "",
    extra: (renderHost.extra as Record<string, unknown> | undefined) ?? {},
    hdrFormat: renderHost.hdrFormat === "pq" ? "pq" : "scrgb",
    displayPeakNits: (renderHost.displayPeakNits as number | undefined) ?? 0,
    adapter: (renderHost.adapter as { name: string; vendorId: number; vramMB: number; integrated: boolean; software: boolean } | undefined)
        ?? { name: "unknown", vendorId: 0, vramMB: 0, integrated: false, software: false },
};

/**
 * Asks the engine to wait: while held, the run does not end at `frames=N` and does not take the `autoshot=N` screenshot. A renderer that
 * is still converging (reference mode) holds until the image is ready, so screenshots always show the finished picture.
 *
 * @example
 * holdExit(true);    // a still converging image: do not end the run or take the autoshot yet
 * holdExit(false);   // converged
 */
export function holdExit(hold: boolean): void {
    native.simHold(hold);
}
