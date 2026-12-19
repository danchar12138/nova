import { renderConfig } from "../app";
import { Vector3 } from "../math";
import type { PerspectiveCamera } from "../scene/camera";
import type { Renderer } from "./renderer";

/** A sequencer key: seconds, world metres, and vertical field of view in degrees. */
export interface CinemaKey {
    seconds: number;
    position: readonly [number, number, number];
    target: readonly [number, number, number];
    fov: number;
}

/** Fixed-time camera sequence for `nova cinema`. Keep the rest of the scene fixed at the same time while samples accumulate.
 * @example
 * const shot = new CinemaSequence([
 *   { seconds: 0, position: [0, 1, 6], target: [0, 1, 0], fov: 40 },
 *   { seconds: 3, position: [2, 1, 5], target: [0, 1, 0], fov: 35 },
 * ]);
 * shot.apply(camera, CinemaSequence.requestedTime ?? 0);
 * if (renderer.mode === "reference") shot.lens(renderer, camera, CinemaSequence.requestedTime ?? 0);
 */
export class CinemaSequence {
    private readonly keys: readonly CinemaKey[];
    constructor(keys: readonly CinemaKey[]) {
        if (!keys.length || keys.some((key, i) => !Number.isFinite(key.seconds) || key.seconds < 0 ||
            (i > 0 && key.seconds <= keys[i - 1]!.seconds) || !(key.fov > 0 && key.fov < 180) ||
            ![...key.position, ...key.target].every(Number.isFinite))) throw new Error("invalid cinema sequence key");
        this.keys = keys.map((key) => ({ ...key, position: [...key.position], target: [...key.target] }));
    }

    /** Exact frame time requested by `nova cinema`, in seconds, or null for an ordinary run. */
    static get requestedTime(): number | null {
        const match = /^cinema@([0-9]+(?:\.[0-9]+)?)$/.exec(renderConfig.view);
        const time = match ? Number(match[1]) : NaN;
        return Number.isFinite(time) ? time : null;
    }

    private sample(seconds: number): [CinemaKey, CinemaKey, number] {
        if (!Number.isFinite(seconds)) throw new Error("invalid cinema time");
        const b = this.keys.findIndex((key) => key.seconds >= seconds);
        const end = this.keys[b === -1 ? this.keys.length - 1 : b]!;
        const start = b <= 0 ? end : this.keys[b - 1]!;
        return [start, end, start === end ? 0 : (seconds - start.seconds) / (end.seconds - start.seconds)];
    }

    /** Poses an unparented camera with piecewise-linear position, target and field of view. */
    apply(camera: PerspectiveCamera, seconds: number): void {
        if (camera.parent) throw new Error("cinema sequence needs an unparented camera");
        const [a, b, t] = this.sample(seconds);
        camera.position.set(...a.position).lerp(new Vector3(...b.position), t);
        const target = new Vector3(...a.target).lerp(new Vector3(...b.target), t);
        if (target.distanceToSquared(camera.position) < 1e-12) throw new Error("cinema camera coincides with its target");
        camera.lookAt(target);
        camera.fov = a.fov + (b.fov - a.fov) * t;
        camera.updateProjectionMatrix();
    }

    /** Applies physical exposure, optional thin lens and a time-sampled camera trajectory to reference mode.
     * Uses renderer camera settings (mm, f-number, metres, seconds). Camera translation, orientation and FOV follow the sequence during exposure.
     * Scene geometry, lighting, aperture radius, focus distance and the initial camera medium remain fixed during the shutter.
     */
    lens(renderer: Renderer, camera: PerspectiveCamera, seconds: number, { depthOfField = true, motionBlur = true }: {
        depthOfField?: boolean; motionBlur?: boolean;
    } = {}): void {
        if (camera.parent) throw new Error("cinema sequence needs an unparented camera");
        this.sample(seconds);
        const settings = renderer.physicalCamera;
        renderer.autoExposure = false;
        renderer.physicalExposure = true;
        const radius = depthOfField ? settings.focalLength * 0.0005 / settings.aperture : 0;
        const focus = settings.focusDistance;
        const shutter = motionBlur ? settings.shutter : 0;
        if (![radius, focus, shutter].every(Number.isFinite) || radius < 0 || focus <= 0 || shutter < 0) throw new Error("invalid cinema optics");
        camera.updateWorldMatrix(true, false);
        const matrix = camera.matrixWorld.elements;
        const open = seconds - shutter / 2, close = seconds + shutter / 2;
        if (shutter > 0 && !(close > open)) throw new Error("cinema shutter duration is lost at this project-clock precision");
        renderer.reference.cameraMotion = motionBlur && shutter > 0 ? {
            shutterOpen: open, shutterClose: close, aspect: camera.aspect,
            keys: this.keys.map((key) => ({ ...key, up: [camera.up.x, camera.up.y, camera.up.z] as const })),
        } : null;
        renderer.reference.cinemaLens = radius > 0 ? {
            right: [matrix[0]!, matrix[1]!, matrix[2]!, radius], up: [matrix[4]!, matrix[5]!, matrix[6]!, focus],
            travel: [0, 0, 0, 0],
        } : null;
    }
}
