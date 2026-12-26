// IES photometric profiles (IESNA LM-63): the candela table of a luminaire becomes a texture the lighting reads by direction.
import { GpuTexture, TextureUsage, createTexture } from "../gpu";
import { NovaError } from "../errors";

const WIDTH = 64;    // azimuth samples around the axis (0..360 degrees)
const HEIGHT = 128;  // samples from the axis (0) to the opposite direction (180 degrees)

/**
 * A parsed IES profile; assign it to `light.ies`. The red channel of `texture` holds the intensity relative to the peak.
 *
 * @example
 * const profile = parseIes(readText("lamps/spot.ies"));
 * lamp.ies = profile;
 * lamp.intensity = 800;   // the peak candela of the light replaces the file's
 */
export class IesProfile {
    /** Intensity by direction relative to the peak: u = azimuth / 360 degrees, v = angle from the light axis / 180 degrees. */
    readonly texture: GpuTexture;
    /** Largest candela value of the file (the light's `intensity` replaces it: set `light.intensity` to the peak you want). */
    readonly peakCandela: number;
    /** Vertical angles (degrees) and horizontal angles (degrees) the file defines. */
    readonly verticalAngles: readonly number[];
    readonly horizontalAngles: readonly number[];

    constructor(texture: GpuTexture, peak: number, vertical: number[], horizontal: number[]) {
        this.texture = texture;
        this.peakCandela = peak;
        this.verticalAngles = vertical;
        this.horizontalAngles = horizontal;
    }

    /** Frees the texture. */
    dispose(): void {
        this.texture.dispose();
    }
}

/** Index of the interval of `angles` (ascending) that holds `x` and the position inside it. */
function bracket(angles: readonly number[], x: number): [number, number] {
    const n = angles.length;
    if (n === 1 || x <= angles[0]!) return [0, 0];
    if (x >= angles[n - 1]!) return [n - 2 < 0 ? 0 : n - 2, 1];
    let i = 0;
    while (i < n - 2 && angles[i + 1]! < x) i++;
    const span = angles[i + 1]! - angles[i]!;
    return [i, span > 0 ? (x - angles[i]!) / span : 0];
}

/**
 * Parses the text of an IES file (LM-63-1995/2002, photometric type C, TILT=NONE) into a texture. Symmetric files (one horizontal
 * angle, 0..90, 0..180 degrees) are expanded around the axis. The vertical angle 0 is the direction the light shines (nadir).
 *
 * @example
 * const profile = parseIes(readTextFile("lights/downlight.ies"));
 * spot.ies = profile;
 * spot.intensity = 1500; // peak candela
 */
export function parseIes(text: string): IesProfile {
    const lines = text.replace(/\r/g, "").split("\n");
    const tilt = lines.findIndex((l) => l.trim().toUpperCase().startsWith("TILT="));
    if (tilt < 0) throw new NovaError("NV-RENDER-0002", "IES file has no TILT= line");
    if (!lines[tilt]!.toUpperCase().includes("NONE")) throw new NovaError("NV-RENDER-0002", "IES files with a TILT table are not supported (use TILT=NONE)");
    const numbers = lines.slice(tilt + 1).join(" ").split(/[\s,]+/).filter((t) => t.length > 0).map(Number);
    if (numbers.length < 13 || numbers.some((v) => Number.isNaN(v))) throw new NovaError("NV-RENDER-0002", "IES file: the photometric header is incomplete or not numeric");
    const nV = numbers[3]!, nH = numbers[4]!;
    const photometricType = numbers[5]!;
    let k = 13;
    const vertical = numbers.slice(k, k + nV); k += nV;
    const horizontal = numbers.slice(k, k + nH); k += nH;
    const multiplier = numbers[2]!;
    const candela = numbers.slice(k, k + nV * nH).map((v) => v * multiplier);
    if (vertical.length !== nV || horizontal.length !== nH || candela.length !== nV * nH) throw new NovaError("NV-RENDER-0002", "IES file: the candela table is shorter than its header says");
    if (photometricType !== 1) throw new NovaError("NV-RENDER-0002", `IES photometric type ${photometricType} is not supported (only type C = 1)`);
    const peak = Math.max(...candela, 1e-6);

    const sample = (vDeg: number, hDeg: number): number => {
        // Expand the symmetry of the horizontal angles to a full 0..360 circle.
        let h = ((hDeg % 360) + 360) % 360;
        const last = horizontal[nH - 1]!;
        if (nH === 1) h = horizontal[0]!;
        else if (last <= 90.01) { h = h > 180 ? 360 - h : h; h = h > 90 ? 180 - h : h; }
        else if (last <= 180.01) { h = h > 180 ? 360 - h : h; }
        const [hi, ht] = bracket(horizontal, h);
        const [vi, vt] = bracket(vertical, vDeg);
        const at = (hh: number, vv: number): number => candela[Math.min(nH - 1, hh) * nV + Math.min(nV - 1, vv)]!;
        const a = at(hi, vi) * (1 - vt) + at(hi, vi + 1) * vt;
        const b = at(hi + 1, vi) * (1 - vt) + at(hi + 1, vi + 1) * vt;
        return (a * (1 - ht) + b * ht) / peak;
    };
    const data = new Float32Array(WIDTH * HEIGHT);
    for (let y = 0; y < HEIGHT; y++) {
        const v = ((y + 0.5) / HEIGHT) * 180;
        for (let x = 0; x < WIDTH; x++) data[y * WIDTH + x] = sample(v, ((x + 0.5) / WIDTH) * 360);
    }
    const texture = createTexture({ width: WIDTH, height: HEIGHT, format: "r32float", usage: TextureUsage.Sampled, name: "nova ies profile" });
    texture.write(data);
    return new IesProfile(texture, peak, vertical, horizontal);
}
