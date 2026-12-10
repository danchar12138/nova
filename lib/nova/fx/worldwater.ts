import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { Mesh } from "../scene/mesh";
import { MeshPhysicalMaterial } from "../scene/material";
import type { WorldMaps } from "./worldmaps";

/**
 * Extracts lake cells and river reaches from an offline drainage raster. Coordinates are in meters and use the same origin as Terrain.
 * The upstream-area threshold is in square meters. Flow lines are D8 reaches; each reach carries downstream UVs.
 * @example
 * const terrain = new Terrain({ maps });
 * scene.add(terrain, createWorldWater(maps, 16000));
 */
export function createWorldWater(maps: WorldMaps, minCatchmentArea = 12_000): Mesh {
    const pos: number[] = [], uv: number[] = [], index: number[] = [];
    const cell = maps.cellMeters, half = maps.size/2, n = maps.resolution;
    const quad = (a: number[], b: number[], c: number[], d: number[]): void => {
        const i = pos.length / 3;
        pos.push(...a, ...b, ...c, ...d);
        uv.push(0, 0, 1, 0, 1, 1, 0, 1);
        index.push(i, i+2, i+1, i, i+3, i+2);
    };
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = i*cell-half, z = j*cell-half;
        const y = maps.at("height", i, j), depth = maps.at("waterDepth", i, j);
        if (depth > .16) {
            const a = cell/2, level = y + depth;
            const x0 = Math.max(-half, x-a), x1 = Math.min(half, x+a);
            const z0 = Math.max(-half, z-a), z1 = Math.min(half, z+a);
            quad([x0,level,z0], [x1,level,z0], [x1,level,z1], [x0,level,z1]);
            continue;
        }
        const area = maps.at("area", i, j);
        const dx = maps.at("flowX", i, j), dz = maps.at("flowZ", i, j);
        if (area < minCatchmentArea || (!dx && !dz)) continue;
        const at = (x: number, z: number): number => maps.sample("height", x, z) + maps.sample("waterDepth", x, z);
        const ex = x+dx*cell, ez = z+dz*cell;
        const width = (a: number): number => Math.min(cell*.24, Math.max(.26, Math.sqrt(a)*.004));
        const offsets = (fx: number, fz: number, w: number): [number, number] => {
            const l = Math.hypot(fx, fz);
            return [fz/l*w, -fx/l*w];
        };
        const [nx, nz] = offsets(dx, dz, width(area));
        const nextX = maps.at("flowX", i+dx, j+dz), nextZ = maps.at("flowZ", i+dx, j+dz);
        const [mx, mz] = nextX || nextZ ? offsets(nextX, nextZ, width(maps.at("area", i+dx, j+dz))) : [nx, nz];
        const h = Math.max(y, at(x+nx,z+nz), at(x-nx,z-nz)) + .025;
        const end = Math.max(at(ex,ez), at(ex+mx,ez+mz), at(ex-mx,ez-mz)) + .025;
        quad([x-nx,h,z-nz], [x+nx,h,z+nz], [ex+mx,end,ez+mz], [ex-mx,end,ez-mz]);
    }
    const geometry = new BufferGeometry()
        .setAttribute("position", new BufferAttribute(Float32Array.from(pos), 3))
        .setAttribute("uv", new BufferAttribute(Float32Array.from(uv), 2))
        .setIndex(index).computeVertexNormals();
    const water = new Mesh(geometry, new MeshPhysicalMaterial({ color: 0x386467, roughness: .12, transmission: .76, ior: 1.333 }));
    water.name = "Baked drainage";
    water.tags.push("look:drainage", "look:water-body");
    return water;
}
