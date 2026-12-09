// HDR output math on the CPU: the ST.2084 (PQ) transfer functions, the Rec.709 <-> Rec.2020 primaries and the neutral axis of the HDR tone curve. They are the
// reference of lib/shaders/nova/hdr.slang and tonemap.slang (tests/projects/lib-tests/tests/hdr.test.ts runs both on the same inputs and compares them),
// and let a game that needs absolute numbers (a settings screen showing "paper white 203 nits is code 0.58") compute them without the GPU.

/** A linear RGB triple. */
export type Rgb = readonly [number, number, number];

const M1 = 0.1593017578125, M2 = 78.84375, C1 = 0.8359375, C2 = 18.8515625, C3 = 18.6875;

/**
 * The ST.2084 (PQ) inverse EOTF: absolute luminance to the code value of an HDR10 signal.
 *
 * @param nits Luminance in cd/m^2 (nits); 0 to 10000, values above are clamped.
 * @returns The PQ code value, 0 to 1 (203 nits, the BT.2408 reference white, is 0.5807; 1000 nits is 0.7518; 10000 nits is 1).
 *
 * @example
 * const code = pqEncode(203);   // 0.5807: where the paper white lands in an HDR10 signal
 */
export function pqEncode(nits: number): number {
    const y = Math.pow(Math.min(Math.max(nits, 0), 10000) / 10000, M1);
    return Math.pow((C1 + C2 * y) / (1 + C3 * y), M2);
}

/**
 * The ST.2084 (PQ) EOTF: the code value of an HDR10 signal to absolute luminance. The inverse of {@link pqEncode}.
 *
 * @param code PQ code value, 0 to 1.
 * @returns Luminance in cd/m^2 (nits), 0 to 10000.
 *
 * @example
 * const nits = pqDecode(0.7518);   // about 1000
 */
export function pqDecode(code: number): number {
    const e = Math.pow(Math.min(Math.max(code, 0), 1), 1 / M2);
    const y = Math.max(e - C1, 0) / (C2 - C3 * e);
    return 10000 * Math.pow(y, 1 / M1);
}

/**
 * Linear Rec.709 (sRGB primaries) to linear Rec.2020 (ITU-R BT.2087 matrix); white stays white, saturated Rec.709 colours land inside the Rec.2020 gamut.
 *
 * @param rgb Linear Rec.709 triple.
 * @returns Linear Rec.2020 triple.
 *
 * @example
 * const [r, g, b] = rec709ToRec2020([1, 0, 0]);   // 0.6274, 0.0691, 0.0164: pure Rec.709 red is not a Rec.2020 primary
 */
export function rec709ToRec2020(rgb: Rgb): [number, number, number] {
    const [r, g, b] = rgb;
    return [0.627404 * r + 0.329283 * g + 0.043313 * b, 0.069097 * r + 0.91954 * g + 0.011362 * b, 0.016391 * r + 0.088013 * g + 0.895595 * b];
}

/**
 * Linear Rec.2020 to linear Rec.709; the inverse of {@link rec709ToRec2020}. Colours outside the Rec.709 gamut come out with negative components.
 *
 * @param rgb Linear Rec.2020 triple.
 * @returns Linear Rec.709 triple.
 *
 * @example
 * const [r] = rec2020ToRec709([0, 1, 0]);   // -0.5876: Rec.2020 green is outside Rec.709
 */
export function rec2020ToRec709(rgb: Rgb): [number, number, number] {
    const [r, g, b] = rgb;
    return [1.660491 * r - 0.587641 * g - 0.07285 * b, -0.12455 * r + 1.1329 * g - 0.008349 * b, -0.018151 * r - 0.100579 * g + 1.11873 * b];
}

/** Tone mapping mode numbers of tonemap.slang (`mode`), in the order of the shader: 0 none, 1 ACES (Hill fit), 2 AgX, 3 Khronos PBR Neutral, 4 ACES 2.0. */
export type ToneMode = 0 | 1 | 2 | 3 | 4;

const ACES_SCALE_G = 1.15, ACES_SCALE_T1 = 0.04;

/**
 * The neutral axis of the SDR tone operator: the display fraction (1 = the display's white, which HDR shows at paper white) of a grey of scene luminance `y`
 * (1 = diffuse white, 0.18 = mid grey). Mirrors `neutralCurve` of tonemap.slang.
 *
 * @param mode 0 none (clamp), 1 ACES Hill fit, 2 AgX, 3 Khronos PBR Neutral, 4 ACES 2.0.
 * @param y Scene luminance, linear, 1 = diffuse white.
 *
 * @example
 * const white = neutralCurve(1, 1);   // about 0.62: where the default ACES shows a diffuse white
 */
export function neutralCurve(mode: ToneMode, y: number): number {
    const sat = (v: number): number => Math.min(Math.max(v, 0), 1);
    if (mode === 1) {
        const a = y * (y + 0.0245786) - 0.000090537;
        const b = y * (0.983729 * y + 0.432951) + 0.238081;
        return sat(a / b);
    }
    if (mode === 2) {
        const inM = [[0.842479062253094, 0.0784335999999992, 0.0792237451477643], [0.0423282422610123, 0.878468636469772, 0.0791661274605434], [0.0423756549057051, 0.0784336, 0.879142973793104]];
        const outM = [[1.19687900512017, -0.0980208811401368, -0.0990297440797205], [-0.0528968517574562, 1.15190312990417, -0.0989611768448433], [-0.0529716355144438, -0.0980434501171241, 1.15107367264116]];
        const minEv = -12.47393, maxEv = 4.026069;
        const v = inM.map((row) => {
            const lin = (row[0]! + row[1]! + row[2]!) * y;
            const l = Math.min(Math.max(Math.log2(Math.max(lin, 1e-10)), minEv), maxEv);
            const x = (l - minEv) / (maxEv - minEv), x2 = x * x, x4 = x2 * x2;
            return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
        });
        const o = outM[1]![0]! * v[0]! + outM[1]![1]! * v[1]! + outM[1]![2]! * v[2]!;
        return sat(Math.pow(Math.max(o, 0), 2.2));
    }
    if (mode === 3) {
        const start = 0.8 - 0.04;
        const offset = y < 0.08 ? y - 6.25 * y * y : 0.04;
        const c = y - offset;
        if (c < start) return c;
        const d = 1 - start;
        const newPeak = 1 - (d * d) / (c + d - start);
        return newPeak;   // a grey stays grey: the desaturation step blends it with itself
    }
    if (mode === 4) {
        const yy = Math.max(y, 0);
        const f = 1.0471038 * Math.pow(yy / (yy + 0.91985825), ACES_SCALE_G);
        return Math.min((f * f) / (f + ACES_SCALE_T1), 1);
    }
    return sat(y);
}

/** The scene luminance below which the HDR output is the SDR picture unchanged (`knee` of tonemap.slang). */
export const HDR_KNEE = 0.5;

/**
 * The HDR tone curve on the neutral axis: display fraction (1 = paper white) of a grey of scene luminance `y` for a display that reaches `headroom` times the
 * paper white (peak / paper white, for example 1000 / 203 = 4.93). Equal to the SDR operator up to {@link HDR_KNEE}, then an exponential shoulder that
 * continues the SDR curve's value and slope and approaches `headroom` asymptotically. Mirrors `hdrExtend` of tonemap.slang (mode 0 passes the scene luminance through).
 *
 * @param mode See {@link neutralCurve}.
 * @param y Scene luminance, linear, 1 = diffuse white.
 * @param headroom Display peak divided by paper white; 1 or less gives the SDR curve.
 *
 * @example
 * const nits = hdrToneCurve(1, 8, 1000 / 203) * 203;   // a highlight eight times brighter than diffuse white, on a 1000 nit display
 */
export function hdrToneCurve(mode: ToneMode, y: number, headroom: number): number {
    if (mode === 0) return y;
    const sdr = neutralCurve(mode, y);
    if (y <= HDR_KNEE || headroom <= 1) return Math.min(sdr, Math.max(headroom, 1));
    const gk = neutralCurve(mode, HDR_KNEE);
    const slope = (neutralCurve(mode, HDR_KNEE + 0.01) - neutralCurve(mode, HDR_KNEE - 0.01)) / 0.02;
    const room = Math.max(headroom - gk, 1e-3);
    return gk + room * (1 - Math.exp((-(y - HDR_KNEE) * slope) / room));
}
