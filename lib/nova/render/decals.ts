import { NovaError } from "../errors";
// Clustered decals: every frame the CPU bins the decal boxes into 16x16 pixel screen tiles and uploads the decals and
// the per-tile lists in one raw buffer; the resolve pass (nova/decals.slang) reads the list of its tile and projects each decal onto
// the surface it shades. Layout (bytes): header 16 | decals count*128 | tiles tilesX*tilesY*8 (offset, count) | indices (uint).
import { Matrix4 } from "../math";
import { BufferUsage, GpuBuffer, createBuffer } from "../gpu";
import type { Decal } from "../scene/decal";
import type { GpuSceneResources } from "./gpuscene";

/**
 * Decals the renderer draws per frame (the nearest ones in `order` are kept).
 *
 * @example
 * if (decals.length >= MAX_DECALS) console.warn(`only the nearest ${MAX_DECALS} decals are drawn`);
 */
export const MAX_DECALS = 256;
const TILE = 16;
const DECAL_BYTES = 128;
const NONE = 0xffffffff;

/**
 * Packs the decals of the scene for the resolve pass.
 *
 * @example
 * // The Renderer owns one and packs the decals of the scene every frame:
 * scene.add(new Decal({ map: bulletTexture, width: 0.3, height: 0.3, depth: 0.4 }));
 */
export class DecalSystem {
    private buffer: GpuBuffer | null = null;
    private readonly scratch = new Matrix4();
    private readonly inverse = new Matrix4();

    /** Number of decals drawn this frame. */
    count = 0;

    /** Shader resource index of the decal buffer, or 0xffffffff when the scene has no decals. */
    update(decals: Decal[], viewProj: Matrix4, width: number, height: number, resources: GpuSceneResources): number {
        const list = decals.filter((d) => d.visible && d.width > 0 && d.height > 0 && d.depth > 0).sort((a, b) => a.order - b.order || a.id - b.id).slice(0, MAX_DECALS);
        this.count = list.length;
        if (list.length === 0) return NONE;
        const tilesX = Math.ceil(width / TILE), tilesY = Math.ceil(height / TILE);
        const tileLists: number[][] = Array.from({ length: tilesX * tilesY }, () => []);
        const decalWords = new ArrayBuffer(list.length * DECAL_BYTES);
        const f = new Float32Array(decalWords), u = new Uint32Array(decalWords);
        const vp = viewProj.elements;
        list.forEach((d, i) => {
            const m = this.scratch.copy(d.matrixWorld).multiply(new Matrix4().makeScale(d.width, d.height, d.depth));
            const inv = this.inverse.copy(m).invert().elements;
            const o = i * (DECAL_BYTES / 4);
            for (let r = 0; r < 3; r++) f.set([inv[r]!, inv[4 + r]!, inv[8 + r]!, inv[12 + r]!], o + r * 4);
            f.set([d.color.r, d.color.g, d.color.b, d.opacity], o + 12);
            if (d.map?.gpuSource || d.normalMap?.gpuSource) throw new NovaError("NV-RENDER-0001", "Borrowed images require a material map; decals do not track GPU producers");
            const albedo = d.map ? resources.getTexture(d.map) : null;
            const normal = d.normalMap ? resources.getTexture(d.normalMap) : null;
            u[o + 16] = albedo ? albedo.srvIndex : NONE;
            u[o + 17] = normal ? normal.srvIndex : NONE;
            u[o + 18] = d.map && albedo ? resources.getSampler(d.map).index : 0;
            f[o + 19] = Math.cos(d.maxAngle);
            f.set([d.roughness ?? -1, d.metalness ?? -1, d.normalScale, 0], o + 20);
            f.set([d.emissive.r * d.emissiveIntensity, d.emissive.g * d.emissiveIntensity, d.emissive.b * d.emissiveIntensity, 0], o + 28);

            // Screen bounds of the box (all of the screen when a corner is behind the camera).
            const e = m.elements;
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, behind = false;
            for (let c = 0; c < 8 && !behind; c++) {
                const lx = c & 1 ? 0.5 : -0.5, ly = c & 2 ? 0.5 : -0.5, lz = c & 4 ? 0.5 : -0.5;
                const wx = e[0]! * lx + e[4]! * ly + e[8]! * lz + e[12]!, wy = e[1]! * lx + e[5]! * ly + e[9]! * lz + e[13]!, wz = e[2]! * lx + e[6]! * ly + e[10]! * lz + e[14]!;
                const cw = vp[3]! * wx + vp[7]! * wy + vp[11]! * wz + vp[15]!;
                if (cw <= 1e-4) { behind = true; break; }
                const cx = (vp[0]! * wx + vp[4]! * wy + vp[8]! * wz + vp[12]!) / cw, cy = (vp[1]! * wx + vp[5]! * wy + vp[9]! * wz + vp[13]!) / cw;
                const px = (cx * 0.5 + 0.5) * width, py = (0.5 - cy * 0.5) * height;
                minX = Math.min(minX, px); maxX = Math.max(maxX, px); minY = Math.min(minY, py); maxY = Math.max(maxY, py);
            }
            const t0x = behind ? 0 : Math.max(0, Math.floor(minX / TILE)), t1x = behind ? tilesX - 1 : Math.min(tilesX - 1, Math.floor(maxX / TILE));
            const t0y = behind ? 0 : Math.max(0, Math.floor(minY / TILE)), t1y = behind ? tilesY - 1 : Math.min(tilesY - 1, Math.floor(maxY / TILE));
            for (let ty = t0y; ty <= t1y; ty++) for (let tx = t0x; tx <= t1x; tx++) tileLists[ty * tilesX + tx]!.push(i);
        });

        const tileCount = tilesX * tilesY;
        let indexCount = 0;
        for (const l of tileLists) indexCount += l.length;
        const bytes = 16 + list.length * DECAL_BYTES + tileCount * 8 + Math.max(indexCount, 1) * 4;
        if (!this.buffer || this.buffer.size < bytes) {
            this.buffer?.dispose();
            this.buffer = createBuffer({ size: Math.ceil((bytes * 1.5) / 256) * 256, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova decals" });
        }
        const data = new Uint32Array(bytes / 4);
        data.set([list.length, tilesX, tilesY, TILE], 0);
        data.set(u, 4);
        const tileBase = 4 + (list.length * DECAL_BYTES) / 4;
        const indexBase = tileBase + tileCount * 2;
        let at = 0;
        tileLists.forEach((l, t) => {
            data[tileBase + t * 2] = at;
            data[tileBase + t * 2 + 1] = l.length;
            data.set(l, indexBase + at);
            at += l.length;
        });
        // The decals hold floats: copy their raw bits (u is a view of the same words).
        this.buffer.write(data);
        return this.buffer.srvIndex;
    }

    dispose(): void {
        this.buffer?.dispose();
        this.buffer = null;
    }
}
