// Procedural textures and small meshes of the characters: the iris texture of an eye, the eyeball mesh with the planar uv the eye shading model
// expects, and a skin pore detail normal map. No external assets.
import { BufferGeometry } from "../scene/geometry";
import { SphereGeometry } from "../scene/geometries";
import { DataTexture, Texture } from "../scene/texture";

function hash(x: number, y: number): number {
    let h = (x * 374761393 + y * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Iris, pupil and sclera in planar uv: the iris is centered at (0.5, 0.5) with radius 0.22 (the EyeMaterial default `irisRadius`). `color` is sRGB 0xRRGGBB. */
export function createIrisTexture(color = 0x4a7a9a, size = 256): Texture {
    const data = new Uint8Array(size * size * 4);
    const cr = ((color >> 16) & 255) / 255, cg = ((color >> 8) & 255) / 255, cb = (color & 255) / 255;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = x / size - 0.5, v = y / size - 0.5;
            const r = Math.hypot(u, v) / 0.22;     // 1 at the limbus
            const a = Math.atan2(v, u);
            let R = 0.93, G = 0.91, B = 0.89;     // sclera
            // faint blood vessels in the sclera
            const vein = Math.max(0, Math.sin(a * 23 + Math.sin(a * 5) * 2)) * Math.max(0, r - 1.15) * 0.1 * hash(Math.floor(a * 40), 3);
            R -= 0.0; G -= vein * 1.2; B -= vein * 1.2;
            if (r < 1.0) {
                const streak = 0.55 + 0.45 * hash(Math.floor((a + Math.PI) * 60), 7) * (0.6 + 0.4 * Math.sin(r * 18 + a * 3));
                const ring = 1 - 0.5 * Math.pow(Math.max(0, (r - 0.8) / 0.2), 2);       // darker limbal ring
                const inner = 0.5 + 0.5 * Math.min(1, Math.max(0, (r - 0.3) / 0.2));       // brown collarette near the pupil
                R = (cr * (0.6 + 0.8 * streak) * inner + 0.25 * (1 - inner)) * ring;
                G = (cg * (0.6 + 0.8 * streak) * inner + 0.15 * (1 - inner)) * ring;
                B = (cb * (0.6 + 0.8 * streak) * inner + 0.08 * (1 - inner)) * ring;
                if (r < 0.36) { R = G = B = 0.01; }
                else if (r < 0.4) { const t = (r - 0.36) / 0.04; R = R * t + 0.01 * (1 - t); G = G * t + 0.01 * (1 - t); B = B * t + 0.01 * (1 - t); }
            } else if (r < 1.06) {
                const t = (r - 1.0) / 0.06;
                R = R * t + 0.1 * (1 - t); G = G * t + 0.1 * (1 - t); B = B * t + 0.1 * (1 - t);
            }
            const o = (y * size + x) * 4;
            data[o] = Math.max(0, Math.min(255, R * 255));
            data[o + 1] = Math.max(0, Math.min(255, G * 255));
            data[o + 2] = Math.max(0, Math.min(255, B * 255));
            data[o + 3] = 255;
        }
    }
    const t = new DataTexture(data, size, size);
    t.colorSpace = "srgb";
    t.wrapS = t.wrapT = "clamp";
    t.name = "iris";
    return t;
}

/** An eyeball sphere (looks along +z) with planar uv: the iris texture is projected along z, so `EyeMaterial` finds the iris at the front. */
export function createEyeballGeometry(radius: number): BufferGeometry {
    const g = new SphereGeometry(radius, 32, 20);
    const pos = g.attributes.position!, uv = g.attributes.uv!;
    for (let i = 0; i < pos.count; i++) {
        uv.array[i * 2] = 0.5 + pos.getX(i) / (2 * radius);
        uv.array[i * 2 + 1] = 0.5 - pos.getY(i) / (2 * radius);
    }
    uv.needsUpdate = true;
    g.computeTangents();
    return g;
}

/** A tiling skin pore detail normal map (tangent space). */
export function createPoreNormalMap(size = 256, strength = 0.6): Texture {
    const h = new Float32Array(size * size);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            // sum of a few cell noises: small dimples (pores) over finer skin grain
            let v = 0;
            for (const [cells, w] of [[16, 1.0], [48, 0.45]] as const) {
                const fx = (x / size) * cells, fy = (y / size) * cells;
                const ix = Math.floor(fx), iy = Math.floor(fy);
                let best = 9;
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const cx = ((ix + dx) % cells + cells) % cells, cy = ((iy + dy) % cells + cells) % cells;
                        const px = ix + dx + hash(cx, cy), py = iy + dy + hash(cy, cx + 31);
                        best = Math.min(best, Math.hypot(fx - px, fy - py));
                    }
                }
                v += w * Math.min(1, best);
            }
            h[y * size + x] = v;
        }
    }
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const l = h[y * size + (x + size - 1) % size]!, r = h[y * size + (x + 1) % size]!;
            const d = h[((y + size - 1) % size) * size + x]!, u = h[((y + 1) % size) * size + x]!;
            let nx = (l - r) * strength, ny = (d - u) * strength, nz = 1;
            const il = 1 / Math.hypot(nx, ny, nz);
            nx *= il; ny *= il; nz *= il;
            const o = (y * size + x) * 4;
            data[o] = (nx * 0.5 + 0.5) * 255; data[o + 1] = (ny * 0.5 + 0.5) * 255; data[o + 2] = (nz * 0.5 + 0.5) * 255; data[o + 3] = 255;
        }
    }
    const t = new DataTexture(data, size, size);
    t.name = "pores";
    return t;
}
