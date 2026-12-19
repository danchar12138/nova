import { NovaError } from "../errors";

/** A perspective camera pose. Position and target use world metres, seconds is the project clock,
 * vertical field of view is in degrees, and up is a nonzero world-space direction normalized at each supplied key.
 */
export interface ReferenceCameraKey {
    /** Project-clock time in seconds. Keys must be strictly increasing. */
    seconds: number;
    /** Camera origin in world metres. */
    position: readonly [number, number, number];
    /** Look-at target in world metres. It must stay distinct from the origin. */
    target: readonly [number, number, number];
    /** World-space direction normalized per supplied key. Magnitude has no effect. */
    up: readonly [number, number, number];
    /** Vertical field of view in degrees, within (0, 180). */
    fov: number;
}

/** A uniformly exposed camera trajectory for a static reference scene.
 * Poses interpolate position, target, up and vertical FOV linearly between keys and hold outside the timeline.
 * The shutter bounds use project seconds. Equal bounds request one fixed pose. Aspect is width / height.
 * Geometry, lights, media, aperture radius and focus distance remain fixed during this exposure.
 */
export interface ReferenceCameraMotion {
    /** Project-authored poses. Outside their timeline the endpoint pose is held. */
    keys: readonly ReferenceCameraKey[];
    /** Beginning of a uniform exposure in project seconds. */
    shutterOpen: number;
    /** End of a uniform exposure in project seconds, at or after shutterOpen. */
    shutterClose: number;
    /** Perspective width / height ratio, finite and positive. */
    aspect: number;
}

/** Settings actually used by a camera-motion exposure. */
export interface ReferenceCameraExposure {
    /** Project seconds at the beginning of exposure. */
    shutterOpen: number;
    /** Project seconds at the end of exposure. */
    shutterClose: number;
    /** Number of encoded poses after clipping to the shutter interval. */
    keyCount: number;
    /** Perspective width / height ratio. */
    aspect: number;
}

/** @internal Encoded exposure. Absolute clock values never enter the float32 GPU time axis. */
export interface PackedReferenceCameraMotion {
    data: Float32Array;
    key: string;
    exposure: ReferenceCameraExposure;
}

type Triple = readonly [number, number, number];
const fail = (message: string): never => { throw new NovaError("NV-RENDER-0001", "reference camera motion " + message); };
const finite = (value: number): boolean => typeof value === "number" && Number.isFinite(value);
const vector = (value: Triple): boolean => Array.isArray(value) && value.length === 3 && Array.from(value).every(finite);
const lerp3 = (a: Triple, b: Triple, t: number): [number, number, number] =>
    [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t, a[2] * (1 - t) + b[2] * t];

function sample(keys: readonly ReferenceCameraKey[], seconds: number): ReferenceCameraKey {
    if (seconds <= keys[0]!.seconds) return { ...keys[0]!, seconds };
    if (seconds >= keys[keys.length - 1]!.seconds) return { ...keys[keys.length - 1]!, seconds };
    let lo = 0, hi = keys.length - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (keys[mid]!.seconds <= seconds) lo = mid; else hi = mid;
    }
    const a = keys[lo]!, b = keys[hi]!;
    const span = b.seconds - a.seconds;
    const t = Number.isFinite(span) ? (seconds - a.seconds) / span : (seconds / 2 - a.seconds / 2) / (b.seconds / 2 - a.seconds / 2);
    return { seconds, position: lerp3(a.position, b.position, t), target: lerp3(a.target, b.target, t),
        up: lerp3(a.up, b.up, t), fov: a.fov + (b.fov - a.fov) * t };
}

function crossesZero(a: Triple, b: Triple): boolean {
    const delta = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const length = delta.reduce((sum, value) => sum + value * value, 0);
    if (length === 0) return a.every((value) => value === 0);
    const t = -(a[0] * delta[0]! + a[1] * delta[1]! + a[2] * delta[2]!) / length;
    return t > 0 && t < 1 && a.every((value, index) => value + delta[index]! * t === 0);
}

/** @internal Validate and encode the active trajectory. Unrepresentable time intervals explicitly fail. */
export function packReferenceCameraMotion(motion: ReferenceCameraMotion): PackedReferenceCameraMotion {
    if (!motion || !Array.isArray(motion.keys) || !motion.keys.length ||
        !finite(motion.shutterOpen) || !finite(motion.shutterClose) || motion.shutterClose < motion.shutterOpen ||
        !Number.isFinite(motion.shutterClose - motion.shutterOpen) ||
        !finite(motion.aspect) || !Number.isFinite(Math.fround(motion.aspect)) || Math.fround(motion.aspect) <= 0) {
        return fail("needs finite ordered shutter bounds, nonempty keys and a positive float32 aspect");
    }
    for (let i = 0; i < motion.keys.length; i++) {
        const key = motion.keys[i]!;
        if (!key || !finite(key.seconds) || i > 0 && key.seconds <= motion.keys[i - 1]!.seconds ||
            !vector(key.position) || !vector(key.target) || !vector(key.up) || !finite(key.fov) || key.fov <= 0 || key.fov >= 180) {
            return fail("needs ordered finite camera keys with three-component vectors and FOV in (0, 180) degrees");
        }
    }
    const canonical = motion.keys.map((key: ReferenceCameraKey) => {
        const largest = Math.max(...key.up.map(Math.abs));
        if (largest === 0) return fail("needs nonzero key up directions");
        const scaled = key.up.map((value) => value / largest);
        const length = Math.hypot(...scaled);
        return { ...key, up: scaled.map((value) => value / length) as [number, number, number] };
    });
    const duration = motion.shutterClose - motion.shutterOpen;
    const keys = duration === 0 ? [sample(canonical, motion.shutterOpen)] : [sample(canonical, motion.shutterOpen),
        ...canonical.filter((key) => key.seconds > motion.shutterOpen && key.seconds < motion.shutterClose),
        sample(canonical, motion.shutterClose)];
    const data = new Float32Array(4 + keys.length * 12);
    new Uint32Array(data.buffer)[0] = keys.length;
    data[1] = motion.aspect;
    let previousDirection: Triple | null = null, previousUp: Triple | null = null;
    for (const [index, key] of keys.entries()) {
        const offset = 4 + index * 12;
        const normalizedTime = duration === 0 ? 0 : (key.seconds - motion.shutterOpen) / duration;
        data.set([...key.position, normalizedTime, ...key.target, key.fov, ...key.up, 0], offset);
        const position = data.subarray(offset, offset + 3), target = data.subarray(offset + 4, offset + 7), up = data.subarray(offset + 8, offset + 11);
        const direction: Triple = [target[0]! - position[0]!, target[1]! - position[1]!, target[2]! - position[2]!];
        const packedUp: Triple = [up[0]!, up[1]!, up[2]!];
        if (!data.subarray(offset, offset + 12).every(Number.isFinite) || data[offset + 7]! <= 0 || data[offset + 7]! >= 180 ||
            !direction.every((value) => Number.isFinite(Math.fround(value))) || direction.every((value) => value === 0) || packedUp.every((value) => value === 0)) return fail("pose collapses or overflows at float32 precision");
        if (index > 0 && data[offset + 3]! <= data[offset - 9]!) return fail("key times collapse on the normalized float32 shutter axis");
        if (previousDirection && crossesZero(previousDirection, direction) || previousUp && crossesZero(previousUp, packedUp)) {
            return fail("an interpolated pose has a zero target direction or up vector");
        }
        previousDirection = direction;
        previousUp = packedUp;
    }
    return { data, key: new Uint32Array(data.buffer).join(","), exposure: {
        shutterOpen: motion.shutterOpen, shutterClose: motion.shutterClose, keyCount: keys.length, aspect: data[1]!,
    } };
}
