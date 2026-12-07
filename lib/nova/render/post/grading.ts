// Color grading data: .cube LUT parsing, a small OpenColorIO subset, evaluation of transform chains on the CPU and baking of a chain into a
// 3D LUT texture layout. Used by ColorGrade (colorgrade.ts); pure functions, no GPU access.
import { NovaError } from "../../errors";

/**
 * Mid grey of the shaper (scene linear 0.18).
 *
 * @example
 * const encoded = shaperEncode(SHAPER_MID_GREY);   // about 0.6
 */
export const SHAPER_MID_GREY = 0.18;
/**
 * Bottom of the shaper range in stops relative to mid grey.
 *
 * @example
 * const black = shaperDecode(0);   // SHAPER_MID_GREY * 2 ** SHAPER_MIN_EV
 */
export const SHAPER_MIN_EV = -10;
/**
 * Top of the shaper range in stops relative to mid grey.
 *
 * @example
 * const white = shaperDecode(1);   // SHAPER_MID_GREY * 2 ** SHAPER_MAX_EV
 */
export const SHAPER_MAX_EV = 6.5;
const SHAPER_RANGE = SHAPER_MAX_EV - SHAPER_MIN_EV;

/**
 * Log2 shaper: scene linear (0.18 = mid grey) to 0..1 over -10 .. +6.5 stops. Unbounded outside the range.
 *
 * @example
 * const u = shaperEncode(0.18);   // mid grey, about 0.6
 */
export function shaperEncode(linear: number): number {
    return (Math.log2(Math.max(linear, 1e-8) / SHAPER_MID_GREY) - SHAPER_MIN_EV) / SHAPER_RANGE;
}

/**
 * Inverse of {@link shaperEncode}.
 *
 * @example
 * const linear = shaperDecode(shaperEncode(0.5));   // 0.5
 */
export function shaperDecode(u: number): number {
    return SHAPER_MID_GREY * 2 ** (u * SHAPER_RANGE + SHAPER_MIN_EV);
}

/** A parsed `.cube` file. `data` holds RGB triples; for 3D tables the red index runs fastest, then green, then blue. */
export interface CubeLut {
    title: string;
    /** 1 for `LUT_1D_SIZE`, 3 for `LUT_3D_SIZE`. */
    dimension: 1 | 3;
    /** Entries per axis. */
    size: number;
    domainMin: [number, number, number];
    domainMax: [number, number, number];
    data: Float32Array;
}

/**
 * Parses the text of an Adobe/Resolve `.cube` file (1D or 3D): `TITLE`, `DOMAIN_MIN`, `DOMAIN_MAX`, `LUT_1D_SIZE`, `LUT_3D_SIZE` and the
 * table rows. Other keywords (`LUT_*_INPUT_RANGE`) are ignored. Throws NV-ASSET-0001 when the table is missing or has the wrong number
 * of rows. `name` is only used in messages.
 *
 * @example
 * ```ts
 * const lut = parseCube("LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n");
 * // lut.size === 2, lut.dimension === 3
 * ```
 */
export function parseCube(text: string, name = "cube"): CubeLut {
    let title = "";
    let dimension: 1 | 3 | 0 = 0;
    let size = 0;
    const domainMin: [number, number, number] = [0, 0, 0];
    const domainMax: [number, number, number] = [1, 1, 1];
    const values: number[] = [];
    for (const raw of text.split(/\r?\n/)) {
        const hash = raw.indexOf("#");
        const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
        if (line === "") continue;
        const parts = line.split(/\s+/);
        const key = parts[0]!.toUpperCase();
        if (key === "TITLE") {
            title = line.slice(5).trim().replace(/^"|"$/g, "");
        } else if (key === "DOMAIN_MIN" || key === "DOMAIN_MAX") {
            const target = key === "DOMAIN_MIN" ? domainMin : domainMax;
            for (let i = 0; i < 3; i++) target[i] = Number(parts[i + 1] ?? target[i]);
        } else if (key === "LUT_1D_SIZE" || key === "LUT_3D_SIZE") {
            dimension = key === "LUT_1D_SIZE" ? 1 : 3;
            size = Number.parseInt(parts[1] ?? "", 10);
        } else if (/^[-+.\d]/.test(parts[0]!)) {
            if (parts.length < 3) throw new NovaError("NV-ASSET-0001", `${name}: table row '${line}' needs three numbers`);
            values.push(Number(parts[0]), Number(parts[1]), Number(parts[2]));
        }
        // Other keywords (LUT_1D_INPUT_RANGE, ...) do not change the table.
    }
    if (dimension === 0 || !(size >= 2)) throw new NovaError("NV-ASSET-0001", `${name}: no LUT_1D_SIZE or LUT_3D_SIZE (at least 2) found`);
    const rows = dimension === 3 ? size * size * size : size;
    if (values.length !== rows * 3 || values.some((v) => !Number.isFinite(v))) {
        throw new NovaError("NV-ASSET-0001", `${name}: expected ${rows} table rows of three numbers, found ${values.length / 3}`);
    }
    return { title, dimension, size, domainMin, domainMax, data: Float32Array.from(values) };
}

/**
 * One step of a grading chain, applied to scene linear Rec.709 RGB. Lookup tables are evaluated in the shaper space (see
 * {@link shaperEncode}): the input is shaper encoded, looked up, and the result is decoded again, so a LUT written for 0..1 log encoded
 * data maps to a graded HDR image and an identity LUT changes nothing.
 */
export type ColorOp =
    | { type: "matrix"; /** 4x4 row-major (OpenColorIO layout); the alpha row and column are ignored except for the offset. */ matrix: number[]; offset: number[] }
    | { type: "exponent"; /** Per channel power (values below 0 pass through). */ value: [number, number, number] }
    | { type: "cdl"; slope: [number, number, number]; offset: [number, number, number]; power: [number, number, number]; saturation: number }
    | { type: "exposureContrast"; /** Stops. */ exposure: number; contrast: number; gamma: number; /** Scene linear value that contrast leaves unchanged. */ pivot: number }
    | { type: "lut"; lut: CubeLut };

function clamp01(x: number): number {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}

function sampleLut(lut: CubeLut, u: [number, number, number], out: [number, number, number]): void {
    const n = lut.size;
    const d = lut.data;
    if (lut.dimension === 1) {
        for (let c = 0; c < 3; c++) {
            const pos = clamp01(u[c]!) * (n - 1);
            const i0 = Math.floor(pos);
            const i1 = Math.min(i0 + 1, n - 1);
            const f = pos - i0;
            out[c] = d[i0 * 3 + c]! * (1 - f) + d[i1 * 3 + c]! * f;
        }
        return;
    }
    const px = clamp01(u[0]!) * (n - 1), py = clamp01(u[1]!) * (n - 1), pz = clamp01(u[2]!) * (n - 1);
    const x0 = Math.floor(px), y0 = Math.floor(py), z0 = Math.floor(pz);
    const x1 = Math.min(x0 + 1, n - 1), y1 = Math.min(y0 + 1, n - 1), z1 = Math.min(z0 + 1, n - 1);
    const fx = px - x0, fy = py - y0, fz = pz - z0;
    for (let c = 0; c < 3; c++) {
        const at = (x: number, y: number, z: number): number => d[((z * n + y) * n + x) * 3 + c]!;
        const c00 = at(x0, y0, z0) * (1 - fx) + at(x1, y0, z0) * fx;
        const c10 = at(x0, y1, z0) * (1 - fx) + at(x1, y1, z0) * fx;
        const c01 = at(x0, y0, z1) * (1 - fx) + at(x1, y0, z1) * fx;
        const c11 = at(x0, y1, z1) * (1 - fx) + at(x1, y1, z1) * fx;
        out[c] = (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
    }
}

const scratchU: [number, number, number] = [0, 0, 0];
const scratchOut: [number, number, number] = [0, 0, 0];

/**
 * Applies one operation to `rgb` (scene linear), in place.
 *
 * @example
 * const rgb: [number, number, number] = [0.18, 0.18, 0.18];
 * applyColorOp({ type: "exposureContrast", exposure: 1, contrast: 1, gamma: 1, pivot: 0.18 }, rgb);   // one stop brighter, in place
 */
export function applyColorOp(op: ColorOp, rgb: [number, number, number]): void {
    switch (op.type) {
        case "matrix": {
            const m = op.matrix, o = op.offset;
            const r = rgb[0], g = rgb[1], b = rgb[2];
            for (let i = 0; i < 3; i++) rgb[i] = m[i * 4]! * r + m[i * 4 + 1]! * g + m[i * 4 + 2]! * b + m[i * 4 + 3]! + (o[i] ?? 0);
            return;
        }
        case "exponent":
            for (let i = 0; i < 3; i++) rgb[i] = rgb[i]! > 0 ? rgb[i]! ** op.value[i]! : rgb[i]!;
            return;
        case "cdl": {
            // ASC CDL slope / offset / power, then saturation about Rec.709 luma. Only the lower bound is clamped (HDR values are kept).
            for (let i = 0; i < 3; i++) rgb[i] = Math.max(rgb[i]! * op.slope[i]! + op.offset[i]!, 0) ** op.power[i]!;
            const luma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
            for (let i = 0; i < 3; i++) rgb[i] = luma + op.saturation * (rgb[i]! - luma);
            return;
        }
        case "exposureContrast": {
            const gain = 2 ** op.exposure;
            const power = op.contrast * op.gamma;
            for (let i = 0; i < 3; i++) {
                const x = rgb[i]! * gain;
                rgb[i] = x > 0 ? op.pivot * (x / op.pivot) ** power : x;
            }
            return;
        }
        case "lut": {
            for (let i = 0; i < 3; i++) scratchU[i] = shaperEncode(rgb[i]!);
            sampleLut(op.lut, scratchU, scratchOut);
            for (let i = 0; i < 3; i++) rgb[i] = shaperDecode(scratchOut[i]!);
            return;
        }
    }
}

/**
 * Applies a chain of operations in order to one linear RGB value and returns it.
 *
 * @example
 * const graded = applyColorChain([{ type: "exponent", value: [0.9, 0.9, 0.9] }], [0.5, 0.4, 0.3]);
 */
export function applyColorChain(ops: readonly ColorOp[], rgb: readonly [number, number, number]): [number, number, number] {
    const v: [number, number, number] = [rgb[0], rgb[1], rgb[2]];
    for (const op of ops) applyColorOp(op, v);
    return v;
}

/**
 * Converts float32 values to IEEE half floats (round to nearest even is not needed for a LUT; values are rounded to nearest).
 *
 * @example
 * const half = new Uint16Array(values.length);
 * floatToHalf(values, half);   // `values`: a Float32Array
 */
export function floatToHalf(values: Float32Array, out: Uint16Array): void {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    for (let i = 0; i < values.length; i++) {
        f32[0] = values[i]!;
        const x = u32[0]!;
        const sign = (x >>> 16) & 0x8000;
        const exp = ((x >>> 23) & 0xff) - 127 + 15;
        const mant = x & 0x7fffff;
        let h: number;
        if (exp >= 31) h = sign | 0x7bff;                                   // overflow: largest finite half
        else if (exp <= 0) h = exp < -10 ? sign : sign | ((mant | 0x800000) >> (14 - exp));  // denormal or zero
        else h = sign | ((exp << 10) + ((mant + 0x1000) >> 13));   // the rounding carry may add one to the exponent
        out[i] = h;
    }
}

/**
 * Bakes a chain into the strip layout the grading shader reads: `size` slices of `size` x `size` texels (x = blue * size + red,
 * y = green), RGBA half floats holding the shaper encoded result of the chain for the (shaper decoded) lattice point.
 * Returns `size^3 * 4` half floats, `size * size` texels per row.
 *
 * @example
 * const lattice = bakeColorChain([{ type: "exponent", value: [1, 1, 1] }], 32);   // 32^3 * 4 half floats
 */
export function bakeColorChain(ops: readonly ColorOp[], size: number): Uint16Array {
    const texels = new Float32Array(size * size * size * 4);
    const rgb: [number, number, number] = [0, 0, 0];
    for (let b = 0; b < size; b++) {
        for (let g = 0; g < size; g++) {
            for (let r = 0; r < size; r++) {
                rgb[0] = shaperDecode(r / (size - 1));
                rgb[1] = shaperDecode(g / (size - 1));
                rgb[2] = shaperDecode(b / (size - 1));
                for (const op of ops) applyColorOp(op, rgb);
                const o = (g * size * size + b * size + r) * 4;
                for (let c = 0; c < 3; c++) {
                    const v = rgb[c]!;
                    texels[o + c] = Number.isFinite(v) && v > 0 ? Math.max(shaperEncode(v), 0) : 0;
                }
                texels[o + 3] = 1;
            }
        }
    }
    const half = new Uint16Array(texels.length);
    floatToHalf(texels, half);
    return half;
}

// ---- OpenColorIO subset --------------------------------------------------------------------------------------------------

type OcioValue = number | number[] | string;

function parseOcioValue(text: string): OcioValue {
    const t = text.trim();
    if (t.startsWith("[")) return t.replace(/^\[|\]$/g, "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
    const n = Number(t);
    if (t !== "" && Number.isFinite(n)) return n;
    return t.replace(/^["']|["']$/g, "");
}

/** Splits `a: 1, b: [1, 2], c: x` at the commas that are not inside brackets. */
function splitTopLevel(text: string): string[] {
    const parts: string[] = [];
    let depth = 0, start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") depth--;
        else if (ch === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
    }
    parts.push(text.slice(start));
    return parts;
}

function parseKeyValues(pairs: string[]): Map<string, OcioValue> {
    const map = new Map<string, OcioValue>();
    for (const pair of pairs) {
        const colon = pair.indexOf(":");
        if (colon <= 0) continue;
        const value = pair.slice(colon + 1);
        if (value.trim() === "") continue;
        map.set(pair.slice(0, colon).trim(), parseOcioValue(value));
    }
    return map;
}

function numbers(map: Map<string, OcioValue>, key: string, count: number, fallback: number[]): number[] {
    const v = map.get(key);
    if (typeof v === "number") return Array<number>(count).fill(v);
    if (Array.isArray(v) && v.length >= count) return v.slice(0, count);
    return fallback;
}

function scalar(map: Map<string, OcioValue>, key: string, fallback: number): number {
    const v = map.get(key);
    return typeof v === "number" ? v : fallback;
}

/** Result of {@link parseOcio}. */
export interface OcioChain {
    ops: ColorOp[];
    /** What was skipped or approximated (unsupported transform types, inverse directions, missing files). */
    warnings: string[];
}

/**
 * Reads the color transforms of a minimal OpenColorIO (`.ocio`) config and returns them as one chain in document order. This is a
 * subset, not an OpenColorIO implementation: there is no color space graph, no looks, displays or views, no roles; it scans the file for
 * `!<MatrixTransform>`, `!<ExponentTransform>`, `!<CDLTransform>`, `!<ExposureContrastTransform>` and `!<FileTransform>` (`.cube` files,
 * path relative to the config) entries, in flow style (`!<CDLTransform> {slope: [1, 1, 1], sat: 1.1}`) or block style (indented
 * `key: value` lines under the tag), and `!<GroupTransform>` is looked through. Everything else (log, range, grading, builtin, `direction:
 * inverse`, `style:` other than linear / the default) is skipped and reported in `warnings`. Use a config that contains just the chain you
 * want applied. The CDL is not clamped above 1 (HDR). `readText` loads referenced files (paths already resolved against the config).
 *
 * @example
 * ```ts
 * const { ops, warnings } = parseOcio("transform: !<CDLTransform> {slope: [1.1, 1.0, 0.9], power: [1, 1, 1], sat: 1.2}", (p) => "");
 * // ops.length === 1, warnings.length === 0
 * ```
 */
export function parseOcio(text: string, readText: (path: string) => string, baseDir = ""): OcioChain {
    const ops: ColorOp[] = [];
    const warnings: string[] = [];
    const lines = text.split(/\r?\n/);
    const known = new Set(["MatrixTransform", "ExponentTransform", "CDLTransform", "ExposureContrastTransform", "FileTransform"]);
    const tag = /!<(\w+)>/g;
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li]!;
        const stripped = line.replace(/\s#.*$/, "");
        tag.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = tag.exec(stripped)) !== null) {
            const name = m[1]!;
            if (name === "GroupTransform" || !name.endsWith("Transform")) continue;
            if (!known.has(name)) {
                warnings.push(`${name} is not supported and was skipped`);
                continue;
            }
            // Parameters: a flow mapping after the tag (may continue on following lines) or the more indented lines below.
            let pairs: string[];
            const after = stripped.slice(m.index + m[0].length).trim();
            if (after.startsWith("{")) {
                let body = after;
                let depth = 0, end = -1;
                let extra = li;
                for (;;) {
                    for (let i = 0; i < body.length; i++) {
                        if (body[i] === "{") depth++;
                        else if (body[i] === "}" && --depth === 0) { end = i; break; }
                    }
                    if (end >= 0 || ++extra >= lines.length) break;
                    body += " " + lines[extra]!.replace(/\s#.*$/, "").trim();
                }
                pairs = splitTopLevel(body.slice(1, end >= 0 ? end : body.length));
            } else {
                const indent = line.length - line.trimStart().length;
                pairs = [];
                for (let j = li + 1; j < lines.length; j++) {
                    const next = lines[j]!.replace(/\s#.*$/, "");
                    if (next.trim() === "") continue;
                    if (next.length - next.trimStart().length <= indent) break;
                    pairs.push(next.trim().replace(/^-\s*/, ""));
                }
            }
            const params = parseKeyValues(pairs);
            const direction = params.get("direction");
            if (direction === "inverse") {
                warnings.push(`${name} with direction inverse is not supported and was skipped`);
                continue;
            }
            switch (name) {
                case "MatrixTransform": {
                    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
                    ops.push({ type: "matrix", matrix: numbers(params, "matrix", 16, identity), offset: numbers(params, "offset", 4, [0, 0, 0, 0]) });
                    break;
                }
                case "ExponentTransform": {
                    const style = params.get("style");
                    if (typeof style === "string" && style !== "pass_thru") warnings.push(`ExponentTransform style '${style}' is applied as pass_thru`);
                    const v = numbers(params, "value", 4, [1, 1, 1, 1]);
                    ops.push({ type: "exponent", value: [v[0]!, v[1]!, v[2]!] });
                    break;
                }
                case "CDLTransform": {
                    const s = numbers(params, "slope", 3, [1, 1, 1]), o = numbers(params, "offset", 3, [0, 0, 0]), pw = numbers(params, "power", 3, [1, 1, 1]);
                    ops.push({
                        type: "cdl", slope: [s[0]!, s[1]!, s[2]!], offset: [o[0]!, o[1]!, o[2]!], power: [pw[0]!, pw[1]!, pw[2]!],
                        saturation: scalar(params, "sat", scalar(params, "saturation", 1)),
                    });
                    break;
                }
                case "ExposureContrastTransform": {
                    const style = params.get("style");
                    if (typeof style === "string" && style !== "linear") {
                        warnings.push(`ExposureContrastTransform style '${style}' is not supported and was skipped`);
                        break;
                    }
                    ops.push({
                        type: "exposureContrast", exposure: scalar(params, "exposure", 0), contrast: scalar(params, "contrast", 1),
                        gamma: scalar(params, "gamma", 1), pivot: scalar(params, "pivot", 0.18),
                    });
                    break;
                }
                case "FileTransform": {
                    const src = params.get("src");
                    if (typeof src !== "string" || !src.toLowerCase().endsWith(".cube")) {
                        warnings.push(`FileTransform '${String(src)}' is skipped: only .cube files are supported`);
                        break;
                    }
                    const path = /^([a-zA-Z]:|\/)/.test(src) || baseDir === "" ? src : `${baseDir}/${src}`;
                    try {
                        ops.push({ type: "lut", lut: parseCube(readText(path), path) });
                    } catch (e) {
                        warnings.push(`FileTransform '${src}' could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
                    }
                    break;
                }
            }
        }
    }
    return { ops, warnings };
}
