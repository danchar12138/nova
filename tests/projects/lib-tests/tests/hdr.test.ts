// HDR output (ADR 0034): the PQ transfer functions and BT.2020 matrix against their definitions, and the GPU tone mapping and UI composite (tonemap.slang,
// uicomposite.slang) against the CPU reference in lib/nova/render/hdr.ts on known inputs. Real HDR10 display output needs an HDR display (docs/known-gaps.md).
import {
    GpuTexture, TextureUsage, createComputePipeline, createTexture, hdrToneCurve, neutralCurve, pqDecode, pqEncode, rec2020ToRec709, rec709ToRec2020, HDR_KNEE,
    type ToneMode,
} from "nova";
import { describe, expect, it } from "nova/test";

const PAPER = 203, PEAK = 1000, HEADROOM = PEAK / PAPER;

describe("PQ (ST.2084)", () => {
    it("encodes the known reference luminances", () => {
        expect(pqEncode(0)).toBeCloseTo(0, 5);                 // the formula gives 7e-7 at 0 nit
        expect(pqEncode(10000)).toBeCloseTo(1, 6);
        expect(pqEncode(100)).toBeCloseTo(0.508078, 5);
        expect(pqEncode(203)).toBeCloseTo(0.580689, 5);      // BT.2408 reference white: 58 % of the signal
        expect(pqEncode(1000)).toBeCloseTo(0.751827, 5);
        expect(pqEncode(4000)).toBeCloseTo(0.902572, 5);
    });
    it("round trips over the whole range", () => {
        let worst = 0;
        for (let i = 0; i <= 400; i++) {
            const nits = 10000 * Math.pow(i / 400, 3);
            worst = Math.max(worst, Math.abs(pqDecode(pqEncode(nits)) - nits) / Math.max(nits, 1e-3));
        }
        expect(worst).toBeLessThan(1e-4);
        for (let i = 0; i <= 100; i++) expect(Math.abs(pqEncode(pqDecode(i / 100)) - i / 100)).toBeLessThan(1e-6);
    });
});

describe("BT.2020 primaries", () => {
    it("keeps white white and matches the BT.2087 matrix", () => {
        const w = rec709ToRec2020([1, 1, 1]);
        for (const c of w) expect(c).toBeCloseTo(1, 4);
        const r = rec709ToRec2020([1, 0, 0]);
        expect(r[0]).toBeCloseTo(0.6274, 3); expect(r[1]).toBeCloseTo(0.0691, 3); expect(r[2]).toBeCloseTo(0.0164, 3);
    });
    it("round trips and puts Rec.2020 green outside Rec.709", () => {
        const c: [number, number, number] = [0.2, 0.5, 0.9];
        const back = rec2020ToRec709(rec709ToRec2020(c));
        for (let i = 0; i < 3; i++) expect(back[i]!).toBeCloseTo(c[i]!, 4);
        expect(rec2020ToRec709([0, 1, 0])[0]).toBeLessThan(-0.5);
    });
});

describe("HDR tone curve", () => {
    const modes: ToneMode[] = [1, 2, 3, 4];
    it("is the SDR operator up to the knee and continuous with its slope there", () => {
        for (const m of modes) {
            for (const y of [0.02, 0.18, 0.4, HDR_KNEE]) expect(hdrToneCurve(m, y, HEADROOM)).toBeCloseTo(neutralCurve(m, y), 6);
            const e = 1e-3;
            const below = (hdrToneCurve(m, HDR_KNEE, HEADROOM) - hdrToneCurve(m, HDR_KNEE - e, HEADROOM)) / e;
            const above = (hdrToneCurve(m, HDR_KNEE + e, HEADROOM) - hdrToneCurve(m, HDR_KNEE, HEADROOM)) / e;
            expect(Math.abs(above - below) / below).toBeLessThan(0.1);
        }
    });
    it("is strictly increasing, uses the headroom and never exceeds it", () => {
        for (const m of modes) {
            let prev = -1;
            for (let i = 0; i <= 200; i++) {
                const y = 0.01 * Math.pow(10000, i / 200);   // 0.01 .. 100
                const v = hdrToneCurve(m, y, HEADROOM);
                expect(v).toBeLessThan(HEADROOM + 1e-9);
                if (y > 0.05) expect(v).toBeGreaterThan(prev);
                prev = v;
            }
            expect(hdrToneCurve(m, 100, HEADROOM)).toBeGreaterThan(0.9 * HEADROOM);   // a very bright highlight reaches the peak range
            expect(hdrToneCurve(m, 4, HEADROOM) * PAPER).toBeGreaterThan(300);         // 4x diffuse white is well over 300 nits, not the SDR's ~190
        }
    });
    it("collapses to the SDR curve without headroom", () => {
        expect(hdrToneCurve(1, 8, 1)).toBeCloseTo(neutralCurve(1, 8), 9);
    });
});

/** The luminances (linear, 1 = diffuse white) the GPU is asked about. */
const GREYS = [0.01, 0.05, 0.18, 0.4, 0.5, 0.6, 1, 2, 4, 8, 16, 64];

/** Runs tonemap.slang on one row of colors (rgb floats), returns the output row. */
async function tonemap(colors: number[][], mode: number, outputMode: number, paperWhiteNits = PAPER, peakNits = PEAK): Promise<number[][]> {
    const n = colors.length;
    const input = createTexture({ width: n, height: 1, format: "rgba32float", usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: "hdr test in" });
    const output = createTexture({ width: n, height: 1, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.CopySrc, name: "hdr test out" });
    input.write(new Float32Array(colors.flatMap((c) => [c[0]!, c[1]!, c[2]!, 1])));
    const pipeline = createComputePipeline({ file: "nova/tonemap.slang", entry: "main", name: "hdr test tonemap" });
    pipeline.dispatchThreads({ input, output: output.uav, size: [n, 1], mode, outputMode, paperWhiteNits, peakNits, frame: 0 }, [n, 1]);
    const rows = await readRow(output, n);
    input.dispose(); output.dispose(); pipeline.dispose();
    return rows;
}

async function readRow(texture: GpuTexture, n: number): Promise<number[][]> {
    const shot = await texture.read();
    const f = new Float32Array(shot.data);
    const out: number[][] = [];
    for (let i = 0; i < n; i++) out.push([f[i * 4]!, f[i * 4 + 1]!, f[i * 4 + 2]!]);
    return out;
}

describe("HDR output on the GPU", () => {
    it("scRGB: the grey ramp follows the CPU tone curve in every mode", async () => {
        for (const m of [1, 2, 3, 4] as ToneMode[]) {
            const out = await tonemap(GREYS.map((y) => [y, y, y]), m, 1);
            GREYS.forEach((y, i) => {
                const expected = (hdrToneCurve(m, y, HEADROOM) * PAPER) / 80;
                const g = out[i]!;
                expect(Math.abs(g[0]! - expected)).toBeLessThan(0.01 * expected + 0.004);
                expect(Math.abs(g[0]! - g[2]!)).toBeLessThan(0.01 * expected + 0.004);   // stays neutral
                expect(g[0]!).toBeLessThan((PEAK / 80) * 1.001);
            });
        }
    });
    it("scRGB: a colour keeps its hue and the SDR rendition below the knee", async () => {
        const sdr = await tonemap([[0.2, 0.1, 0.05], [0.05, 0.1, 0.3]], 1, 0);
        const hdr = await tonemap([[0.2, 0.1, 0.05], [0.05, 0.1, 0.3]], 1, 1);
        const lin = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
        for (let i = 0; i < 2; i++) for (let c = 0; c < 3; c++) expect(Math.abs(hdr[i]![c]! / (PAPER / 80) - lin(sdr[i]![c]!))).toBeLessThan(0.012);
        const hot = (await tonemap([[8, 4, 2]], 1, 1))[0]!;   // an orange highlight: the order of the channels (hue) must survive
        expect(hot[0]!).toBeGreaterThan(hot[1]!); expect(hot[1]!).toBeGreaterThan(hot[2]!);
    });
    it("HDR10: no tone mapping encodes the scene colour as PQ of BT.2020 at the paper white", async () => {
        const colors = [[0.18, 0.18, 0.18], [1, 1, 1], [1, 0, 0], [0.2, 0.6, 0.1], [4.926, 4.926, 4.926], [0, 0, 0]];
        const out = await tonemap(colors, 0, 2);
        colors.forEach((c, i) => {
            const e = rec709ToRec2020([c[0]! * PAPER, c[1]! * PAPER, c[2]! * PAPER]).map((v) => pqEncode(Math.max(v, 0)));
            for (let k = 0; k < 3; k++) expect(Math.abs(out[i]![k]! - e[k]!)).toBeLessThan(1.5 / 1023);
        });
        expect(Math.abs(out[1]![1]! - 0.580689)).toBeLessThan(1.5 / 1023);   // diffuse white lands on 58 % of the signal
        expect(Math.abs(pqDecode(out[4]![0]!) - 1000)).toBeLessThan(8);       // 4.926 x paper white is the 1000 nit peak
    });
    it("HDR10 and scRGB agree on the picture: PQ decodes to the scRGB luminance", async () => {
        const colors = GREYS.map((y) => [y, y * 0.8, y * 0.5]);
        const a = await tonemap(colors, 4, 1);
        const b = await tonemap(colors, 4, 2);
        colors.forEach((_, i) => {
            const nits2020 = [0, 1, 2].map((k) => pqDecode(b[i]![k]!));
            const lin709 = rec2020ToRec709([nits2020[0]!, nits2020[1]!, nits2020[2]!]);
            for (let k = 0; k < 3; k++) expect(Math.abs(lin709[k]! - a[i]![k]! * 80)).toBeLessThan(0.02 * a[i]![k]! * 80 + 1.5);
        });
    });
    it("the highlight range follows peakNits and paperWhiteNits", async () => {
        const dim = (await tonemap([[64, 64, 64]], 1, 1, 203, 400))[0]![0]! * 80;
        const bright = (await tonemap([[64, 64, 64]], 1, 1, 203, 2000))[0]![0]! * 80;
        expect(dim).toBeLessThan(401); expect(dim).toBeGreaterThan(300);
        expect(bright).toBeLessThan(2001); expect(bright).toBeGreaterThan(1500);
        const high = (await tonemap([[0.18, 0.18, 0.18]], 1, 1, 400, 1000))[0]![0]! * 80;
        const low = (await tonemap([[0.18, 0.18, 0.18]], 1, 1, 200, 1000))[0]![0]! * 80;
        expect(Math.abs(high / low - 2)).toBeLessThan(0.02);   // the SDR part scales with the paper white
    });
});

describe("UI over HDR", () => {
    async function compose(outputMode: number, scene: number[], ui: number[]): Promise<number[]> {
        const sceneTex = createTexture({ width: 1, height: 1, format: "rgba32float", usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: "hdr ui scene" });
        const uiTex = createTexture({ width: 1, height: 1, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: "hdr ui layer" });
        const output = createTexture({ width: 1, height: 1, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.CopySrc, name: "hdr ui out" });
        sceneTex.write(new Float32Array([scene[0]!, scene[1]!, scene[2]!, 1]));
        uiTex.write(new Uint8Array(ui));
        const pipeline = createComputePipeline({ file: "nova/uicomposite.slang", entry: "main", name: "hdr test ui" });
        pipeline.dispatchThreads({ scene: sceneTex, ui: uiTex, output: output.uav, size: [1, 1], outputMode, paperWhiteNits: PAPER }, [1, 1]);
        const out = (await readRow(output, 1))[0]!;
        sceneTex.dispose(); uiTex.dispose(); output.dispose(); pipeline.dispose();
        return out;
    }
    it("puts UI white at the paper white in scRGB and in HDR10", async () => {
        const sc = await compose(1, [0, 0, 0], [255, 255, 255, 255]);
        for (const v of sc) expect(v).toBeCloseTo(PAPER / 80, 3);
        const pq = await compose(2, [0, 0, 0], [255, 255, 255, 255]);
        for (const v of pq) expect(Math.abs(v - 0.580689)).toBeLessThan(1e-4);
    });
    it("blends in linear light in HDR10", async () => {
        const base = pqEncode(500);   // a scene pixel of 500 nits, grey
        const half = await compose(2, [base, base, base], [0, 0, 0, 128]);   // black UI at 50 % over it: 250 nits
        expect(Math.abs(pqDecode(half[1]!) - 500 * (1 - 128 / 255))).toBeLessThan(3);
    });
});
