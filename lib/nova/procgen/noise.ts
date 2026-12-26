// Noise library whose CPU (this file) and GPU (lib/shaders/nova/noise.slang) results agree: both use the same integer hash (PCG3D),
// the same lattice, gradient set and quintic fade, so a value computed here and in a shader for the same point and seed differs only by
// 32-bit float rounding (about 1e-5). Use it for terrain, textures, scattering and animation on the CPU and for materials and effects on the GPU.
//
//   import { noise } from "nova";
//   const h = noise.fbm3(x * 0.01, 0, z * 0.01, { seed: 7, octaves: 5 });      // -1..1
//   // GPU: import nova.noise;   float h = noiseFbm3(p * 0.01, 7u, 5, 2.0, 0.5);

const U32 = 0xffffffff;

/**
 * PCG3D hash (Jarzynski and Olano): three unsigned 32-bit lattice coordinates in, three hashed values out.
 *
 * @example
 * const [h] = pcg3d(ix, iy, iz);
 * const unit = h / 4294967296;   // 0..1
 */
export function pcg3d(x: number, y: number, z: number): [number, number, number] {
    let vx = x >>> 0, vy = y >>> 0, vz = z >>> 0;
    vx = (Math.imul(vx, 1664525) + 1013904223) >>> 0;
    vy = (Math.imul(vy, 1664525) + 1013904223) >>> 0;
    vz = (Math.imul(vz, 1664525) + 1013904223) >>> 0;
    vx = (vx + Math.imul(vy, vz)) >>> 0;
    vy = (vy + Math.imul(vz, vx)) >>> 0;
    vz = (vz + Math.imul(vx, vy)) >>> 0;
    vx = (vx ^ (vx >>> 16)) >>> 0;
    vy = (vy ^ (vy >>> 16)) >>> 0;
    vz = (vz ^ (vz >>> 16)) >>> 0;
    vx = (vx + Math.imul(vy, vz)) >>> 0;
    vy = (vy + Math.imul(vz, vx)) >>> 0;
    vz = (vz + Math.imul(vx, vy)) >>> 0;
    return [vx, vy, vz];
}

/** Seed mixed into the lattice z coordinate so that seeds give unrelated fields. */
function seedMix(seed: number): number {
    return Math.imul(seed >>> 0, 747796405) >>> 0;
}

function hash(ix: number, iy: number, iz: number, seed: number): [number, number, number] {
    return pcg3d(ix, iy, (iz + seedMix(seed)) >>> 0);
}

const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const toUnit = (h: number): number => h * (1 / 4294967296);

// The 16 gradients of improved Perlin noise (12 edge directions, 4 repeated).
const GRAD: readonly (readonly [number, number, number])[] = [
    [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0], [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
    [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1], [1, 1, 0], [-1, 1, 0], [0, -1, 1], [0, -1, -1],
];

/**
 * Value noise: hashed values on the lattice, smoothly interpolated. Range -1..1.
 *
 * @example
 * const n = value3(p.x * 0.1, p.y * 0.1, p.z * 0.1, 7);   // -1..1
 */
export function value3(x: number, y: number, z: number, seed = 0): number {
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    const tx = fade(x - fx), ty = fade(y - fy), tz = fade(z - fz);
    const c = (dx: number, dy: number, dz: number): number => toUnit(hash(fx + dx, fy + dy, fz + dz, seed)[0]) * 2 - 1;
    return lerp(
        lerp(lerp(c(0, 0, 0), c(1, 0, 0), tx), lerp(c(0, 1, 0), c(1, 1, 0), tx), ty),
        lerp(lerp(c(0, 0, 1), c(1, 0, 1), tx), lerp(c(0, 1, 1), c(1, 1, 1), tx), ty), tz);
}

/** Gradient (Perlin) noise. Range about -1..1 (the 3D version stays within ±1). */
export function perlin3(x: number, y: number, z: number, seed = 0): number {
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    const rx = x - fx, ry = y - fy, rz = z - fz;
    const tx = fade(rx), ty = fade(ry), tz = fade(rz);
    const g = (dx: number, dy: number, dz: number): number => {
        const gr = GRAD[hash(fx + dx, fy + dy, fz + dz, seed)[0] & 15]!;
        return gr[0] * (rx - dx) + gr[1] * (ry - dy) + gr[2] * (rz - dz);
    };
    return lerp(
        lerp(lerp(g(0, 0, 0), g(1, 0, 0), tx), lerp(g(0, 1, 0), g(1, 1, 0), tx), ty),
        lerp(lerp(g(0, 0, 1), g(1, 0, 1), tx), lerp(g(0, 1, 1), g(1, 1, 1), tx), ty), tz);
}

/** Worley (cellular) noise: distance to the nearest of one hashed feature point per cell (F1) and to the second nearest (F2). */
export function worley3(x: number, y: number, z: number, seed = 0): { f1: number; f2: number } {
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    let f1 = 8, f2 = 8;
    for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const h = hash(fx + dx, fy + dy, fz + dz, seed);
                const px = fx + dx + toUnit(h[0]) - x, py = fy + dy + toUnit(h[1]) - y, pz = fz + dz + toUnit(h[2]) - z;
                const d = Math.sqrt(px * px + py * py + pz * pz);
                if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) f2 = d;
            }
        }
    }
    return { f1, f2 };
}

/** Options of the fractal sums. */
export interface FractalOptions {
    seed?: number;
    /** Number of layers, default 5. */
    octaves?: number;
    /** Frequency multiplier per layer, default 2. */
    lacunarity?: number;
    /** Amplitude multiplier per layer, default 0.5. */
    gain?: number;
}

/** Fractal Brownian motion of Perlin noise, normalized by the sum of the amplitudes (about -1..1). */
export function fbm3(x: number, y: number, z: number, options: FractalOptions = {}): number {
    const seed = options.seed ?? 0, octaves = options.octaves ?? 5, lac = options.lacunarity ?? 2, gain = options.gain ?? 0.5;
    let sum = 0, amp = 1, norm = 0, f = 1;
    for (let i = 0; i < octaves; i++) {
        sum += amp * perlin3(x * f, y * f, z * f, seed + i * 31);
        norm += amp;
        amp *= gain;
        f *= lac;
    }
    return sum / norm;
}

/** Ridged multifractal: sharp crests (0..1).
 * @example const value = ridged3(0.1, 0.5, 0.7, { seed: 2 });
 */
export function ridged3(x: number, y: number, z: number, options: FractalOptions = {}): number {
    const seed = options.seed ?? 0, octaves = options.octaves ?? 5, lac = options.lacunarity ?? 2, gain = options.gain ?? 0.5;
    let sum = 0, amp = 1, norm = 0, f = 1;
    for (let i = 0; i < octaves; i++) {
        const r = 1 - Math.abs(perlin3(x * f, y * f, z * f, seed + i * 31));
        sum += amp * r * r;
        norm += amp;
        amp *= gain;
        f *= lac;
    }
    return sum / norm;
}

/** The noise functions in one object: `noise.fbm3(...)`. The `2` versions sample the plane z = 0. */
export const noise = {
    pcg3d,
    value3,
    perlin3,
    worley3,
    fbm3,
    ridged3,
    value2: (x: number, y: number, seed = 0): number => value3(x, y, 0, seed),
    perlin2: (x: number, y: number, seed = 0): number => perlin3(x, y, 0, seed),
    worley2: (x: number, y: number, seed = 0): { f1: number; f2: number } => worley3(x, y, 0, seed),
    fbm2: (x: number, y: number, options: FractalOptions = {}): number => fbm3(x, y, 0, options),
    ridged2: (x: number, y: number, options: FractalOptions = {}): number => ridged3(x, y, 0, options),
};

void U32;
