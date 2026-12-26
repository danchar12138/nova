const scratch = new Float32Array(1), bits = new Uint32Array(scratch.buffer);

/** Encode a finite float32 value as binary16 bits, nearest with ties to even, saturating overflow at ±65504.
 * The numeric units do not change. Returns an unsigned 16-bit word, not the rounded value.
 * @example
 * const one = packFiniteHalf(1); // 0x3c00
 */
export function packFiniteHalf(value: number): number {
    scratch[0] = value;
    const x = bits[0]!, sign = (x >>> 16) & 0x8000, exp = ((x >>> 23) & 255) - 112;
    if (exp < -10) return sign;
    if (exp >= 31) return sign | 0x7bff;
    const shift = exp <= 0 ? 14 - exp : 13;
    const mantissa = (x & 0x7fffff) | (exp <= 0 ? 0x800000 : 0);
    const rounded = (mantissa + (1 << (shift - 1)) - 1 + ((mantissa >>> shift) & 1)) >>> shift;
    // Addition carries into the exponent at the subnormal boundary and powers of two.
    return sign | Math.min(0x7bff, (Math.max(0, exp) << 10) + rounded);
}

let halfValues: Float32Array | undefined;

/** @internal Lazily expand all binary16 words once per runtime (256 KiB). Treat as read-only. */
export function halfTable(): Readonly<Float32Array> {
    if (halfValues) return halfValues;
    const values = new Float32Array(65536);
    for (let exp = 0; exp < 32; exp++) {
        const scale = 2 ** (Math.max(1, exp) - 25);
        for (let m = 0; m < 1024; m++) {
            const word = (exp << 10) | m;
            const magnitude = exp === 31 ? (m ? NaN : Infinity) : (m + (exp ? 1024 : 0)) * scale;
            values[word] = magnitude;
            values[word | 0x8000] = -magnitude;
        }
    }
    halfValues = values;
    return values;
}
