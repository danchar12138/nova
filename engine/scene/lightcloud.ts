// LightCloud: a large set of small point lights stored as plain typed arrays (up to hundreds of thousands), for the hybrid renderer's ReSTIR DI
//. Scripts move or recolor the lights by writing the arrays and calling `markDirty()`; there is one object, not one per light.
import { Object3D } from "./object3d";

/** Constructor options of {@link LightCloud}. */
export interface LightCloudOptions {
    /** Distance in meters beyond which a light no longer lights anything (default 4). Positive ranges limit grid work. Nonpositive ranges have no distance cutoff. */
    range?: number;
    /** Radius of the emitting spheres in meters (default 0, points). */
    radius?: number;
}

/**
 * Many point lights in one object. Positions are world space (the object's own transform is ignored). Only the hybrid renderer
 * (`mode=hybrid`) draws it: its lights are sampled with ReSTIR DI, every one casts a ray traced shadow.
 *
 * @example
 * const lights = new LightCloud(100_000, { range: 3 });
 * for (let i = 0; i < lights.count; i++) lights.set(i, Math.random() * 200, 1 + Math.random() * 8, Math.random() * 200, 4, 3, 2);
 * scene.add(lights);
 */
export class LightCloud extends Object3D {
    readonly isLightCloud = true;
    readonly count: number;
    /** Four floats per light: world position x, y, z and the range in meters. */
    readonly positions: Float32Array;
    /** Four floats per light: color times luminous intensity (candela) as r, g, b and the radius of the emitting sphere. */
    readonly colors: Float32Array;
    /** Incremented by {@link markDirty}; the renderer uploads the arrays when it changed. */
    version = 1;

    constructor(count: number, options: LightCloudOptions = {}) {
        super();
        this.type = "LightCloud";
        this.count = Math.max(0, Math.floor(count));
        this.positions = new Float32Array(this.count * 4);
        this.colors = new Float32Array(this.count * 4);
        const range = options.range ?? 4, radius = options.radius ?? 0;
        for (let i = 0; i < this.count; i++) { this.positions[i * 4 + 3] = range; this.colors[i * 4 + 3] = radius; }
    }

    /** Sets position and color (already multiplied by the intensity in candela) of light `i`. Call {@link markDirty} after a batch. */
    set(i: number, x: number, y: number, z: number, r: number, g: number, b: number): this {
        const p = this.positions, c = this.colors, o = i * 4;
        p[o] = x; p[o + 1] = y; p[o + 2] = z;
        c[o] = r; c[o + 1] = g; c[o + 2] = b;
        return this;
    }

    /** Tells the renderer that positions or colors were written. */
    markDirty(): this { this.version++; return this; }
}
