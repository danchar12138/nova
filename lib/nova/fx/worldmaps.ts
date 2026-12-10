import { NovaError } from "../errors";
import { readFile } from "../fs";

const layout = ["height", "slope", "aspect", "curvature", "area", "waterDepth", "wetness", "sunHours", "soil", "lithology", "biome",
    "road", "building", "sediment", "flowX", "flowZ", "canopy", "subcanopy", "shrubs", "herbs", "groundcover", "litter"] as const;

/** Baked map channel. Height, waterDepth, soil and sediment are in m, area in m², slope/aspect in radians and curvature in 1/m. */
export type WorldMapField = typeof layout[number];

/** Metric square raster read from `nova world bake`. East is +X, south is +Z, and the grid is centered on the origin. */
export class WorldMaps {
    private constructor(readonly resolution: number, readonly cellMeters: number,
                        private readonly channels: Map<WorldMapField, Float32Array>) {}

    /** Side length in meters, measured between the first and last samples. */
    get size(): number { return this.cellMeters * (this.resolution - 1); }

    /**
     * Loads a baked grid from the project filesystem.
     * @example
     * const maps = WorldMaps.load("assets/catchment.nwm");
     * const lakeDepthMeters = maps.sample("waterDepth", 12, -5);
     */
    static load(path: string): WorldMaps {
        const file = readFile(path);
        if (file.byteLength < 16) throw new NovaError("NV-ASSET-0001", `Incomplete world map header: ${path}`);
        const header = new DataView(file);
        const n = header.getUint32(4, true), cell = header.getFloat32(8, true);
        if (header.getUint32(0, true) !== 0x314d574e || n < 3 || n > 1025 || !(cell >= 0.09999999 && cell <= 1000) ||
            header.getUint32(12, true) !== layout.length || file.byteLength !== 16 + 4 * layout.length * n * n) {
            throw new NovaError("NV-ASSET-0001", `Invalid NWM1 world map: ${path}`);
        }
        const channels = new Map<WorldMapField, Float32Array>();
        layout.forEach((key, i) => {
            const values = new Float32Array(file, 16 + 4*n*n*i, n*n);
            if (values.some((v) => !Number.isFinite(v))) throw new NovaError("NV-ASSET-0001", `Non-finite ${key} in ${path}`);
            channels.set(key, values);
        });
        return new WorldMaps(n, cell, channels);
    }

    /** Grid sample at integer column and row, clamped to the baked extent. */
    at(field: WorldMapField, col: number, row: number): number {
        const last = this.resolution - 1;
        return this.channels.get(field)![Math.max(0, Math.min(last, row)) * this.resolution + Math.max(0, Math.min(last, col))]!;
    }

    /** Samples a scalar channel at world (x,z) in meters. Angles and categorical fields use the nearest sample. */
    sample(field: WorldMapField, x: number, z: number): number {
        const last = this.resolution - 1, half = this.size / 2;
        const gx = Math.min(last, Math.max(0, (x + half) / this.cellMeters));
        const gz = Math.min(last, Math.max(0, (z + half) / this.cellMeters));
        if (field === "aspect" || field === "lithology" || field === "biome" || field === "flowX" || field === "flowZ") {
            return this.at(field, Math.round(gx), Math.round(gz));
        }
        const i = Math.floor(gx), j = Math.floor(gz), a = gx - i, b = gz - j;
        const top = this.at(field, i, j) * (1-a) + this.at(field, i+1, j) * a;
        const bottom = this.at(field, i, j+1) * (1-a) + this.at(field, i+1, j+1) * a;
        return top * (1-b) + bottom * b;
    }
}
