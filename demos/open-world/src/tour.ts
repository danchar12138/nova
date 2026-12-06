// The automatic tour: a closed spline over the island, parametrised by distance so the camera flies at a steady speed. The height is
// the ground (or the surface of a lake) under the path plus a clearance, smoothed so that the flight does not follow every bump.
// Pure maths (no GPU): tests/tour.test.ts checks the clearance and the loop.

/** A point of the path: ground position (m) and the clearance above the ground (m). */
export interface Waypoint { x: number; z: number; agl: number }

/** The loop: south sea -> south coast -> valley lake -> the hills -> mountain lake -> east coast -> north coast -> west coast -> south. */
export const TOUR_POINTS: readonly Waypoint[] = [
    { x: 120, z: 1750, agl: 24 },
    { x: 150, z: 1320, agl: 18 },
    { x: 170, z: 960, agl: 30 },
    { x: 190, z: 700, agl: 34 },
    { x: 230, z: 250, agl: 70 },
    { x: 520, z: -160, agl: 90 },
    { x: 1030, z: -20, agl: 52 },
    { x: 1330, z: 220, agl: 40 },
    { x: 1560, z: -250, agl: 22 },
    { x: 1500, z: -800, agl: 26 },
    { x: 900, z: -1330, agl: 20 },
    { x: 100, z: -1380, agl: 26 },
    { x: -700, z: -1180, agl: 34 },
    { x: -1350, z: -620, agl: 24 },
    { x: -1620, z: 120, agl: 16 },
    { x: -1480, z: 760, agl: 28 },
    { x: -1000, z: 1260, agl: 22 },
    { x: -400, z: 1560, agl: 22 },
];

const STEP = 4;   // meters between the samples of the distance table

function catmull(p0: number, p1: number, p2: number, p3: number, t: number): number {
    const t2 = t * t, t3 = t2 * t;
    return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

/** What the camera needs of a tour frame: position and the point it looks at. */
export interface TourPose { position: [number, number, number]; target: [number, number, number]; heading: number }

export class Tour {
    /** Length of the loop, meters. */
    readonly length: number;
    private readonly xs: Float32Array;
    private readonly zs: Float32Array;
    private readonly ys: Float32Array;
    private readonly count: number;

    /**
     * @param ground height of whatever the camera must clear (terrain, lakes), meters; it is also clamped at the sea level 0.
     * @param speed meters per second along the path (used by `distanceAt`).
     */
    constructor(private readonly ground: (x: number, z: number) => number, readonly speed = 32, points: readonly Waypoint[] = TOUR_POINTS) {
        const n = points.length;
        // Dense samples of the closed spline, then resampled at equal distances.
        const dense: Array<[number, number, number]> = [];
        for (let i = 0; i < n; i++) {
            const p0 = points[(i + n - 1) % n]!, p1 = points[i]!, p2 = points[(i + 1) % n]!, p3 = points[(i + 2) % n]!;
            for (let k = 0; k < 60; k++) {
                const t = k / 60;
                dense.push([catmull(p0.x, p1.x, p2.x, p3.x, t), catmull(p0.z, p1.z, p2.z, p3.z, t), catmull(p0.agl, p1.agl, p2.agl, p3.agl, t)]);
            }
        }
        const cum = [0];
        for (let i = 1; i <= dense.length; i++) {
            const a = dense[i - 1]!, b = dense[i % dense.length]!;
            cum.push(cum[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
        }
        this.length = cum[cum.length - 1]!;
        this.count = Math.floor(this.length / STEP);
        this.xs = new Float32Array(this.count);
        this.zs = new Float32Array(this.count);
        const agl = new Float32Array(this.count);
        let j = 0;
        for (let i = 0; i < this.count; i++) {
            const d = (i / this.count) * this.length;
            while (cum[j + 1]! < d) j++;
            const u = (d - cum[j]!) / Math.max(cum[j + 1]! - cum[j]!, 1e-6);
            const a = dense[j]!, b = dense[(j + 1) % dense.length]!;
            this.xs[i] = a[0] + (b[0] - a[0]) * u;
            this.zs[i] = a[1] + (b[1] - a[1]) * u;
            agl[i] = a[2] + (b[2] - a[2]) * u;
        }
        // Height: the highest ground within 30 m of the point plus the clearance, then two moving averages (about 100 m each side).
        const raw = new Float32Array(this.count);
        for (let i = 0; i < this.count; i++) {
            let g = 0;
            for (const [ox, oz] of [[0, 0], [30, 0], [-30, 0], [0, 30], [0, -30]] as const) g = Math.max(g, ground(this.xs[i]! + ox, this.zs[i]! + oz));
            raw[i] = g + agl[i]!;
        }
        const envelope = new Float32Array(this.count);
        const reach = Math.round(60 / STEP);
        for (let i = 0; i < this.count; i++) {
            let m = -1e9;
            for (let k = -reach; k <= reach; k++) m = Math.max(m, raw[(i + k + this.count) % this.count]!);
            envelope[i] = m;
        }
        this.ys = this.blur(this.blur(envelope, Math.round(100 / STEP)), Math.round(60 / STEP));
        for (let i = 0; i < this.count; i++) this.ys[i] = Math.max(this.ys[i]!, raw[i]!);
    }

    private blur(src: Float32Array, radius: number): Float32Array {
        const out = new Float32Array(src.length);
        for (let i = 0; i < src.length; i++) {
            let s = 0;
            for (let k = -radius; k <= radius; k++) s += src[(i + k + src.length) % src.length]!;
            out[i] = s / (2 * radius + 1);
        }
        return out;
    }

    private sample(distance: number): [number, number, number] {
        const f = ((((distance / this.length) % 1) + 1) % 1) * this.count;
        const i = Math.floor(f), u = f - i, k = (i + 1) % this.count;
        return [this.xs[i]! + (this.xs[k]! - this.xs[i]!) * u, this.ys[i]! + (this.ys[k]! - this.ys[i]!) * u, this.zs[i]! + (this.zs[k]! - this.zs[i]!) * u];
    }

    /** Camera position and look target at `distance` meters along the loop (wraps around). */
    poseAt(distance: number): TourPose {
        const p = this.sample(distance);
        const ahead = this.sample(distance + 110);
        const near = this.sample(distance + 12);
        // Look slightly down toward what is ahead, never below the horizon of the sea.
        const ty = Math.max(ahead[1] - 16, Math.max(this.ground(ahead[0], ahead[2]), 0) + 8);
        return { position: p, target: [ahead[0], ty, ahead[2]], heading: Math.atan2(near[0] - p[0], -(near[2] - p[2])) };
    }

    /** The distance of the path point closest to (x, z), meters. */
    nearest(x: number, z: number): number {
        let best = 0, bd = Infinity;
        for (let i = 0; i < this.count; i++) {
            const d = (this.xs[i]! - x) ** 2 + (this.zs[i]! - z) ** 2;
            if (d < bd) { bd = d; best = i; }
        }
        return (best / this.count) * this.length;
    }
}
