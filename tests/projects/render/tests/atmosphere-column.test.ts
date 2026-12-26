import { BufferUsage, createBuffer, createComputePipeline, createTexture, TextureUsage } from "nova";
import { describe, expect, it } from "nova/test";

type Vec3 = readonly [number, number, number];
type Probe = { name: string; origin: Vec3; dir: Vec3; limit: number };

const radius = 6360;
const top = radius + 100;
const groundHeight = 123;
const rayleigh = [0.005802, 0.013558, 0.033100];
const mieScatter = 0.003996;
const mieAbsorb = 0.004440;
const ozone = [0.000650, 0.001881, 0.000085];
const rayleighScale = 8;
const mieScale = 1.2;

function simpson(f: (x: number) => number, a: number, b: number, fa: number, fm: number, fb: number, old: number, eps: number, depth: number): number {
    const m = (a + b) / 2;
    const fl = f((a + m) / 2), fr = f((m + b) / 2);
    const l = (m - a) / 6 * (fa + 4 * fl + fm), r = (b - m) / 6 * (fm + 4 * fr + fb);
    const delta = l + r - old;
    if (depth === 0 || Math.abs(delta) < 15 * eps) return l + r + delta / 15;
    return simpson(f, a, m, fa, fl, fm, l, eps / 2, depth - 1) + simpson(f, m, b, fm, fr, fb, r, eps / 2, depth - 1);
}

// Independent Float64 oracle: planet-centered Cartesian intersections + adaptive Simpson in distance.
// No shader-specific stable radius difference, altitude knots, or Gauss–Legendre integration.
function oracle(p: Probe, coefficient: number): { depth: number[]; signedLength: number } {
    const o = [p.origin[0] / 1000, radius + (p.origin[1] + groundHeight) / 1000, p.origin[2] / 1000];
    const [dx, dy, dz] = p.dir;
    const b = o[0]! * dx + o[1]! * dy + o[2]! * dz;
    const normSq = o.reduce((sum, x) => sum + x * x, 0);
    const dSq = dx * dx + dy * dy + dz * dz;
    const roots = (r: number) => {
        const discriminant = b * b - dSq * (normSq - r * r);
        if (discriminant <= 0) return null;
        const s = Math.sqrt(discriminant);
        return [(-b - s) / dSq, (-b + s) / dSq] as const;
    };
    const zero = [0, 0, 0];
    if (normSq < radius * radius) return { depth: zero, signedLength: -1 };
    const bounds = roots(top);
    if (!bounds) return { depth: zero, signedLength: 0 };
    const start = Math.max(0, bounds[0]);
    const limit = Math.min(p.limit / 1000, bounds[1]);
    if (start >= limit) return { depth: zero, signedLength: 0 };
    const floor = roots(radius)?.[0] ?? -1;
    const hitsGround = floor >= 0 && floor < limit;
    const end = hitsGround ? floor : limit;
    const altitude = (t: number) => Math.max(0, Math.hypot(o[0]! + dx * t, o[1]! + dy * t, o[2]! + dz * t) - radius);
    const integrate = (f: (h: number) => number) => {
        const sample = (t: number) => f(altitude(t));
        let sum = 0;
        // Seed panels guard the oracle against falsely converging on a narrow, interior density peak.
        const panels = 128;
        for (let i = 0; i < panels; i++) {
            const a = start + (end - start) * i / panels, b = start + (end - start) * (i + 1) / panels;
            const fa = sample(a), fm = sample((a + b) / 2), fb = sample(b);
            sum += simpson(sample, a, b, fa, fm, fb, (b - a) * (fa + 4 * fm + fb) / 6, 1e-10, 16);
        }
        return sum;
    };
    if (!coefficient) return { depth: zero, signedLength: hitsGround ? -(1 + end) : end - start };
    const r = integrate((h) => Math.exp(-h / rayleighScale)), m = integrate((h) => Math.exp(-h / mieScale));
    const o3 = integrate((h) => Math.max(0, 1 - Math.abs(h - 25) / 15));
    return { depth: rayleigh.map((c, i) => (c * r + (mieAbsorb + mieScatter) * m + ozone[i]! * o3) * coefficient),
        signedLength: hitsGround ? -(1 + end) : end - start };
}

const up = [0, 1, 0] as const, down = [0, -1, 0] as const, horizon = [0, 0, 1] as const;
const to = (elevation: number): Vec3 => [0, Math.fround(Math.sin(elevation)), Math.fround(Math.cos(elevation))];
const limb = -Math.acos((radius + 0.6) / (radius + 200 + groundHeight / 1000));
const distant = 1e9;
const probes: Probe[] = [
    { name: "zenith", origin: [0, -123, 0], dir: up, limit: distant },
    { name: "short camera ray", origin: [100, -121, 50], dir: horizon, limit: 350 },
    { name: "left and right of a grazing minimum", origin: [0, 250, 0], dir: to(-0.007), limit: distant },
    { name: "horizontal at sea level", origin: [0, -123, 0], dir: horizon, limit: distant },
    { name: "sun below horizon", origin: [0, -121, 0], dir: to(-0.018), limit: distant },
    { name: "both sides of ozone peak", origin: [0, 10500, 0], dir: up, limit: 27500 },
    { name: "orbital entry", origin: [0, 200000, 0], dir: down, limit: 130000 },
    { name: "orbital ground hit", origin: [0, 200000, 0], dir: down, limit: distant },
    { name: "orbital limb", origin: [0, 200000, 0], dir: to(limb), limit: distant },
    { name: "orbital miss", origin: [0, 200000, 0], dir: horizon, limit: distant },
    { name: "altitude offset over a distant horizontal position", origin: [19500, -50, -46500], dir: to(0.04), limit: 148000 },
    { name: "centimetres above ground", origin: [0, Math.fround(-122.991), 0], dir: down, limit: distant },
    { name: "ground origin downwards", origin: [0, -123, 0], dir: down, limit: distant },
    { name: "geometry before ground", origin: [0, -118, 0], dir: down, limit: 4.9 },
];

describe("reference atmosphere RGB extinction", () => {
    it("matches independent Float64 integration from sub-metre paths through orbital rays", async () => {
        const atmosphere = createBuffer({ size: 192, stride: 192, usage: BufferUsage.Storage | BufferUsage.CopyDst });
        const input = createBuffer({ size: 32 * probes.length, stride: 32, usage: BufferUsage.Storage | BufferUsage.CopyDst });
        const output = createTexture({ width: probes.length, height: 1, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.CopySrc });
        let pipeline: ReturnType<typeof createComputePipeline> | undefined;
        try {
            input.write(new Float32Array(probes.flatMap((p) => [...p.origin, p.limit, ...p.dir, 0])));
            pipeline = createComputePipeline({ file: "atmosphere_column.slang", entry: "main" });
            for (const coefficient of [1, 0]) {
                const packed = new Float32Array(48);
                packed.set([...rayleigh.map((x) => x * coefficient), rayleighScale], 0);
                packed.set([mieScatter * coefficient, mieScatter * coefficient, mieScatter * coefficient, mieScale], 4);
                packed.set([mieAbsorb * coefficient, mieAbsorb * coefficient, mieAbsorb * coefficient, 0.8], 8);
                packed.set(ozone.map((x) => x * coefficient), 12);
                packed.set([radius, top, 1, groundHeight], 20);
                atmosphere.write(packed);
                pipeline.dispatchThreads({ atmosphere, probes: input, output: output.uav, count: probes.length }, [probes.length, 1]);
                const result = await output.read();
                const data = new DataView(result.data);
                const depthTolerance = 2e-5;
                const lengthTolerance = 4e-4; // km, for long chord intersections in Float32
                for (let i = 0; i < probes.length; i++) {
                    const probe = probes[i]!;
                    const expected = oracle(probe, coefficient);
                    const depth = expected.depth.map((_, c) => data.getFloat32(i * 16 + 4 * c, true));
                    const signedLength = data.getFloat32(i * 16 + 12, true);
                    const error = Math.max(...depth.map((v, c) => Math.abs(v - expected.depth[c]!)));
                    console.log(JSON.stringify({ name: probe.name, coefficient, expected, depth, signedLength, error }));
                    expect(signedLength < 0).toBe(expected.signedLength < 0);
                    expect(Math.abs(signedLength - expected.signedLength) <= lengthTolerance).toBe(true);
                    expect(error <= depthTolerance).toBe(true);
                    if (!coefficient) expect(error).toBe(0);
                    if (probe.name === "centimetres above ground") {
                        expect(Math.abs(signedLength - expected.signedLength) < 2e-7).toBe(true);
                        expect(signedLength < -1).toBe(true);
                    }
                }
            }
        } finally {
            pipeline?.dispose();
            output.dispose();
            input.dispose();
            atmosphere.dispose();
        }
    });

    it("estimates escape and separate Rayleigh and aerosol collision energy with a vacuum RGB channel", async () => {
        const atmosphere = createBuffer({ size: 192, stride: 192, usage: BufferUsage.Storage | BufferUsage.CopyDst });
        const input = createBuffer({ size: 32, stride: 32, usage: BufferUsage.Storage | BufferUsage.CopyDst });
        const count = 512;
        const output = createTexture({ width: count, height: 3, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.CopySrc });
        let pipeline: ReturnType<typeof createComputePipeline> | undefined;
        try {
            const r = [0, 0.09, 0.05], m = [0, 0.04, 0.18], absorption = [0, 0.12, 0.03];
            const scale = 4;
            const distance = 16000;
            const packed = new Float32Array(48);
            packed.set([...r, scale], 0);
            packed.set([...m, scale], 4);
            packed.set([...absorption, 0.8], 8);
            packed.set([radius, top, 0, 0], 20);
            atmosphere.write(packed);
            input.write(new Float32Array([0, 0, 0, distance, 0, 1, 0, 0]));
            pipeline = createComputePipeline({ file: "atmosphere_column.slang", entry: "flight" });
            pipeline.dispatchThreads({ atmosphere, probes: input, output: output.uav, count }, [count, 1]);
            const result = await output.read();
            const data = new DataView(result.data);
            // Along the vertical the two species share a profile. Integrate the column exactly,
            // then split the collision CDF by scattering/total extinction for each wavelength.
            const column = scale * -Math.expm1(-distance / (1000 * scale));
            const extinction = r.map((v, c) => v + m[c]! + absorption[c]!);
            const noEvent = extinction.map((e) => Math.exp(-column * e));
            const collision = (sigma: readonly number[]) => sigma.map((v, c) => {
                const tt = extinction[c]!;
                return tt > 0 ? v / tt * (1 - noEvent[c]!) : 0;
            });
            const expected = [noEvent, collision(r), collision(m)];
            const measured = expected.map((_, row) => {
                const sum = [0, 0, 0];
                for (let x = 0; x < count; x++) {
                    const i = row * result.rowPitch + x * 16;
                    expect(data.getFloat32(i + 12, true)).toBe(0);
                    for (let c = 0; c < 3; c++) sum[c]! += data.getFloat32(i + 4 * c, true);
                }
                return sum.map((v) => v / count);
            });
            const worst = Math.max(...measured.flatMap((row, y) => row.map((v, c) => Math.abs(v - expected[y]![c]!))));
            console.log(JSON.stringify({ name: "atmosphere free flight energy", samples: count * 1024, expected, measured, worst }));
            expect(worst <= 0.005).toBe(true);
            expect(measured[1]![0]).toBe(0);
            expect(measured[2]![0]).toBe(0);
        } finally {
            pipeline?.dispose();
            output.dispose();
            input.dispose();
            atmosphere.dispose();
        }
    });
});
