// Color: stored as linear Rec.709 floats (PLAN 4.5). Hex values and CSS strings are interpreted as sRGB and converted,
// like Three.js ColorManagement.

const srgbToLinear = (c: number): number => (c < 0.04045 ? c * (1 / 12.92) : Math.pow((c + 0.055) / 1.055, 2.4));
const linearToSrgb = (c: number): number => (c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

const NAMED: Record<string, number> = {
    black: 0x000000, white: 0xffffff, red: 0xff0000, green: 0x008000, lime: 0x00ff00, blue: 0x0000ff, yellow: 0xffff00,
    cyan: 0x00ffff, magenta: 0xff00ff, orange: 0xffa500, gray: 0x808080, grey: 0x808080, purple: 0x800080, pink: 0xffc0cb,
    brown: 0xa52a2a, silver: 0xc0c0c0, gold: 0xffd700, skyblue: 0x87ceeb, tomato: 0xff6347, orangered: 0xff4500,
};

/** An RGB color; `r`, `g`, `b` are linear floats (not clamped to 1, so HDR emissive colors work). */
export class Color {
    r = 1;
    g = 1;
    b = 1;

    /** `new Color(0xff8800)`, `new Color("#f80")`, `new Color("tomato")`, `new Color(r, g, b)` (linear floats) or `new Color()` (white). */
    constructor(r?: number | string | Color, g?: number, b?: number) {
        if (r === undefined) return;
        if (g === undefined && b === undefined) this.set(r);
        else this.setRGB(r as number, g!, b!);
    }

    set(value: number | string | Color): this {
        if (typeof value === "number") return this.setHex(value);
        if (typeof value === "string") return this.setStyle(value);
        return this.copy(value);
    }
    /** From a linear-float triple. */
    setRGB(r: number, g: number, b: number): this { this.r = r; this.g = g; this.b = b; return this; }
    /** From a 0xRRGGBB value interpreted as sRGB. */
    setHex(hex: number): this {
        return this.setRGB(srgbToLinear(((hex >> 16) & 255) / 255), srgbToLinear(((hex >> 8) & 255) / 255), srgbToLinear((hex & 255) / 255));
    }
    /** From hue, saturation and lightness in 0..1 (interpreted as sRGB values, like Three.js). */
    setHSL(h: number, s: number, l: number): this {
        h = ((h % 1) + 1) % 1;
        const q = l <= 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
        const hue = (t: number): number => {
            t = ((t % 1) + 1) % 1;
            return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * 6 * (2 / 3 - t) : p;
        };
        return this.setRGB(srgbToLinear(s === 0 ? l : hue(h + 1 / 3)), srgbToLinear(s === 0 ? l : hue(h)), srgbToLinear(s === 0 ? l : hue(h - 1 / 3)));
    }
    /** Hue, saturation and lightness (sRGB values) in 0..1. */
    getHSL(target: { h: number; s: number; l: number } = { h: 0, s: 0, l: 0 }): { h: number; s: number; l: number } {
        const r = linearToSrgb(this.r), g = linearToSrgb(this.g), b = linearToSrgb(this.b);
        const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
        let h = 0, s = 0;
        if (max !== min) {
            const d = max - min;
            s = l <= 0.5 ? d / (max + min) : d / (2 - max - min);
            h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
            h /= 6;
        }
        target.h = h; target.s = s; target.l = l;
        return target;
    }
    /** `#rgb`, `#rrggbb`, `rgb(r, g, b)` or a small set of named colors; sRGB. */
    setStyle(style: string): this {
        const s = style.trim().toLowerCase();
        let m = /^#([0-9a-f]{3})$/.exec(s);
        if (m) return this.setHex(parseInt(m[1].split("").map((c) => c + c).join(""), 16));
        m = /^#([0-9a-f]{6})$/.exec(s);
        if (m) return this.setHex(parseInt(m[1], 16));
        const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
        if (rgb) return this.setHex((+rgb[1] << 16) | (+rgb[2] << 8) | +rgb[3]);
        if (s in NAMED) return this.setHex(NAMED[s]);
        throw new Error(`Color: cannot parse '${style}'`);
    }
    setScalar(v: number): this { return this.setRGB(v, v, v); }
    copy(c: Color): this { return this.setRGB(c.r, c.g, c.b); }
    clone(): Color { return new Color(this.r, this.g, this.b); }
    /** The sRGB value as 0xRRGGBB. */
    getHex(): number {
        const q = (v: number) => Math.round(Math.max(0, Math.min(1, linearToSrgb(v))) * 255);
        return (q(this.r) << 16) | (q(this.g) << 8) | q(this.b);
    }
    getHexString(): string { return this.getHex().toString(16).padStart(6, "0"); }
    add(c: Color): this { return this.setRGB(this.r + c.r, this.g + c.g, this.b + c.b); }
    multiply(c: Color): this { return this.setRGB(this.r * c.r, this.g * c.g, this.b * c.b); }
    multiplyScalar(s: number): this { return this.setRGB(this.r * s, this.g * s, this.b * s); }
    lerp(c: Color, t: number): this { return this.setRGB(this.r + (c.r - this.r) * t, this.g + (c.g - this.g) * t, this.b + (c.b - this.b) * t); }
    /** Rec.709 luminance of the linear color. */
    luminance(): number { return 0.2126 * this.r + 0.7152 * this.g + 0.0722 * this.b; }
    equals(c: Color): boolean { return this.r === c.r && this.g === c.g && this.b === c.b; }
    toArray(out: number[] = [], offset = 0): number[] { out[offset] = this.r; out[offset + 1] = this.g; out[offset + 2] = this.b; return out; }
    fromArray(a: ArrayLike<number>, offset = 0): this { return this.setRGB(a[offset], a[offset + 1], a[offset + 2]); }
}
