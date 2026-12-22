// Layered materials and material blending (PLAN P11): `mixMaterials` interpolates two OpenPBR materials, `layerMaterials` stacks materials with a
// coverage each (paint over metal, dirt over stone, wet over dry).
//
//   const rusty = mixMaterials(steel, rust, 0.6);                       // 60 % rust
//   const car = layerMaterials(paintedMetal, [{ material: dirt, coverage: 0.3 }]);
//
// The blend is made on the parameters (the result is one OpenPBRMaterial that renders in all four modes), so the coverage is uniform over the
// material; for a coverage that varies over the surface use a map: `mixMaterials(a, b, t, { map })` blends the base color maps of the two with the
// mask image on the CPU (the other parameters still use `t`).
import { Color } from "../math";
import { OpenPBRMaterial } from "./material";
import { DataTexture, Texture } from "./texture";

/** Options of {@link mixMaterials}: an optional mask image for a coverage that varies over the surface. */
export interface MixOptions {
    /** Mask image (r channel, 0 = `a`, 1 = `b`) used for the base color maps; both materials need a base color map of the same size. */
    map?: Texture;
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Blends two OpenPBR materials: numbers, colors and vectors are interpolated by `t` (0 = `a`, 1 = `b`); textures and the shading model come from the nearer one.
 * @example const m = mixMaterials(new OpenPBRMaterial(), new OpenPBRMaterial(), 0.5);
 */
export function mixMaterials(a: OpenPBRMaterial, b: OpenPBRMaterial, t: number, options: MixOptions = {}): OpenPBRMaterial {
    const out = new OpenPBRMaterial();
    const near = t < 0.5 ? a : b;
    for (const key of Object.keys(out) as Array<keyof OpenPBRMaterial>) {
        const va = a[key] as unknown, vb = b[key] as unknown;
        const k = key as string;
        if (typeof va === "number" && typeof vb === "number") {
            if (k === "id" || k === "version") continue;
            (out as unknown as Record<string, unknown>)[k] = lerp(va, vb, t);
        } else if (va instanceof Color && vb instanceof Color) {
            (out as unknown as Record<string, Color>)[k] = new Color().copy(va).lerp(vb, t);
        } else if (Array.isArray(va) && Array.isArray(vb) && va.length === vb.length && va.every((x) => typeof x === "number")) {
            (out as unknown as Record<string, unknown>)[k] = va.map((x, i) => lerp(x as number, vb[i] as number, t));
        } else if (va instanceof Texture || vb instanceof Texture || k === "shadingModel") {
            (out as unknown as Record<string, unknown>)[k] = near[key];
        }
    }
    out.name = `${a.name || "a"}+${b.name || "b"}`;
    if (options.map && a.baseColorMap && b.baseColorMap) out.baseColorMap = blendTextures(a.baseColorMap, b.baseColorMap, options.map);
    return out;
}

/**
 * Stacks `layers` over `base`: each layer replaces the material below it by its `coverage` (0..1), applied from the first to the last.
 *
 * @example
 * const car = layerMaterials(paintedMetal, [{ material: dirt, coverage: 0.3 }]);   // 30 % dirt over the paint
 */
export function layerMaterials(base: OpenPBRMaterial, layers: Array<{ material: OpenPBRMaterial; coverage: number }>): OpenPBRMaterial {
    let result = base;
    for (const l of layers) result = mixMaterials(result, l.material, Math.max(0, Math.min(1, l.coverage)));
    return result;
}

/** CPU blend of two rgba8 textures by the r channel of a mask (all the same size). */
function blendTextures(a: Texture, b: Texture, mask: Texture): Texture {
    const da = a.data as Uint8Array | null, db = b.data as Uint8Array | null, dm = mask.data as Uint8Array | null;
    if (!da || !db || !dm || a.format !== "rgba8" || b.format !== "rgba8" || mask.format !== "rgba8" || a.width !== b.width || a.width !== mask.width || a.height !== b.height || a.height !== mask.height) {
        throw new Error("mixMaterials: the base color maps and the mask must be rgba8 textures of the same size with CPU data (block-compressed textures cannot be blended: load them with `compress = false`)");
    }
    const out = new Uint8Array(da.length);
    for (let i = 0; i < da.length; i += 4) {
        const m = dm[i]! / 255;
        for (let c = 0; c < 4; c++) out[i + c] = Math.round(lerp(da[i + c]!, db[i + c]!, m));
    }
    const t = new DataTexture(out, a.width, a.height);
    t.colorSpace = a.colorSpace;
    return t;
}
