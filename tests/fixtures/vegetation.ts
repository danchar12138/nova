// Legacy geometry for fixed regressions only. Never exported by the engine.
import { BufferAttribute, BufferGeometry, Color, DataTexture, DoubleSide, MeshStandardMaterial, type VegetationSpecies } from "nova";

// ---- procedural geometry -----------------------------------------------------------------------------------------------------------------------

/** Accumulates triangles (position, normal, uv) into a BufferGeometry. */
class MeshBuilder {
    pos: number[] = [];
    nor: number[] = [];
    uv: number[] = [];
    idx: number[] = [];
    vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number): number {
        this.pos.push(x, y, z);
        this.nor.push(nx, ny, nz);
        this.uv.push(u, v);
        return this.pos.length / 3 - 1;
    }
    tri(a: number, b: number, c: number): void { this.idx.push(a, b, c); }
    build(): BufferGeometry {
        const g = new BufferGeometry();
        g.setAttribute("position", new BufferAttribute(new Float32Array(this.pos), 3));
        g.setAttribute("normal", new BufferAttribute(new Float32Array(this.nor), 3));
        g.setAttribute("uv", new BufferAttribute(new Float32Array(this.uv), 2));
        g.setIndex(this.idx);
        return g;
    }
    /** A closed or open tube / cone along +y from `y0` to `y1`, with radii `r0` and `r1` and `segments` sides. */
    cone(cx: number, y0: number, cz: number, y1: number, r0: number, r1: number, segments: number, jitter = 0, seed = 1): void {
        const rows = 2;
        const base = this.pos.length / 3;
        const slope = (r0 - r1) / Math.max(y1 - y0, 1e-3);
        for (let j = 0; j <= rows; j++) {
            const t = j / rows;
            const y = y0 + (y1 - y0) * t, r = r0 + (r1 - r0) * t;
            for (let i = 0; i <= segments; i++) {
                const a = (i / segments) * Math.PI * 2;
                const w = 1 + jitter * (hash(i % segments, j, seed) - 0.5) * 2;
                const nl = Math.hypot(1, slope);
                this.vertex(cx + Math.cos(a) * r * w, y, cz + Math.sin(a) * r * w, Math.cos(a) / nl, slope / nl, Math.sin(a) / nl, i / segments, t);
            }
        }
        const stride = segments + 1;
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < segments; i++) {
                const a = base + j * stride + i, b = a + 1, c = a + stride, d = c + 1;
                // Counter clockwise seen from outside (the geometric normal points out: single sided materials show the outer surface, rays hit the front).
                this.tri(a, c, b);
                this.tri(b, c, d);
            }
        }
    }
    /** A noise displaced ellipsoid (a leaf blob or a rock). */
    blob(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, seed: number, roughness: number, segments = 10, rings = 7): void {
        const base = this.pos.length / 3;
        const p: number[][] = [];
        for (let j = 0; j <= rings; j++) {
            const v = j / rings, phi = v * Math.PI;
            for (let i = 0; i <= segments; i++) {
                const theta = (i / segments) * Math.PI * 2;
                const wob = 1 + roughness * (hash(i % segments, j, seed) - 0.5) * 2;
                const x = Math.sin(phi) * Math.cos(theta) * wob, y = Math.cos(phi) * wob, z = Math.sin(phi) * Math.sin(theta) * wob;
                p.push([cx + x * rx, cy + y * ry, cz + z * rz]);
                this.vertex(cx + x * rx, cy + y * ry, cz + z * rz, 0, 1, 0, i / segments, v);
            }
        }
        const stride = segments + 1;
        for (let j = 0; j < rings; j++) {
            for (let i = 0; i < segments; i++) {
                const a = base + j * stride + i, b = a + 1, c = a + stride, d = c + 1;
                this.tri(a, b, c);
                this.tri(b, d, c);
            }
        }
        // Normals from the geometry (smooth): accumulate face normals.
        const acc = new Float32Array((this.pos.length / 3 - base) * 3);
        for (let k = this.idx.length - 6 * segments * rings; k < this.idx.length; k += 3) {
            const [ia, ib, ic] = [this.idx[k]! - base, this.idx[k + 1]! - base, this.idx[k + 2]! - base];
            const A = p[ia]!, B = p[ib]!, C = p[ic]!;
            const ux = B[0]! - A[0]!, uy = B[1]! - A[1]!, uz = B[2]! - A[2]!, vx = C[0]! - A[0]!, vy = C[1]! - A[1]!, vz = C[2]! - A[2]!;
            const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            for (const i of [ia, ib, ic]) { acc[i * 3]! += nx; acc[i * 3 + 1]! += ny; acc[i * 3 + 2]! += nz; }
        }
        for (let i = 0; i < acc.length / 3; i++) {
            const l = Math.hypot(acc[i * 3]!, acc[i * 3 + 1]!, acc[i * 3 + 2]!) || 1;
            // Outward from the center by the face winding; flip if pointing inward.
            let nx = acc[i * 3]! / l, ny = acc[i * 3 + 1]! / l, nz = acc[i * 3 + 2]! / l;
            const q = p[i]!;
            if (nx * (q[0]! - cx) + ny * (q[1]! - cy) + nz * (q[2]! - cz) < 0) { nx = -nx; ny = -ny; nz = -nz; }
            this.nor[(base + i) * 3] = nx; this.nor[(base + i) * 3 + 1] = ny; this.nor[(base + i) * 3 + 2] = nz;
        }
    }
    /** A leaf card: a quad of `w` x `h` meters centred at (cx, cy, cz), turned by `yaw` around y and tipped by `tilt` (radians), with the normal facing out of the crown at (ox, oy, oz). */
    card(cx: number, cy: number, cz: number, w: number, h: number, yaw: number, tilt: number, ox: number, oy: number, oz: number): void {
        const base = this.pos.length / 3;
        const cyw = Math.cos(yaw), syw = Math.sin(yaw), ct = Math.cos(tilt), st = Math.sin(tilt);
        // Local frame: u along the width (in the xz plane), v along the length (tipped up/down by tilt), n = u x v.
        const ux = cyw, uz = syw;
        const vx = -syw * st, vy = ct, vz = cyw * st;
        let nx = -syw * ct, ny = -st, nz = cyw * ct;   // u x v
        // Face the outside of the crown (the card is double sided; the shading normal follows the outward side).
        const sgn = nx * ox + ny * oy + nz * oz < 0 ? -1 : 1;
        const l = Math.hypot(nx, ny, nz) || 1;
        nx = (sgn * nx) / l; ny = (sgn * ny) / l; nz = (sgn * nz) / l;
        // Blend the card normal toward the outward direction so the crown shades as a volume, not as a pile of flat cards.
        const ol = Math.hypot(ox, oy, oz) || 1;
        nx = nx * 0.45 + (ox / ol) * 0.55; ny = ny * 0.45 + (oy / ol) * 0.55; nz = nz * 0.45 + (oz / ol) * 0.55;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        const corners: [number, number, number, number][] = [[-0.5, 0, 0, 0], [0.5, 0, 1, 0], [0.5, 1, 1, 1], [-0.5, 1, 0, 1]];
        for (const [a, b, u, v] of corners) {
            const lx = a * w, ly = (b - 0.5) * h;
            this.vertex(cx + ux * lx + vx * ly, cy + vy * ly, cz + uz * lx + vz * ly, nx, ny, nz, u, v);
        }
        // The winding follows the outward normal, so the geometric normal and the vertex normal agree on which side is the front.
        if (sgn > 0) { this.tri(base, base + 1, base + 2); this.tri(base, base + 2, base + 3); }
        else { this.tri(base, base + 2, base + 1); this.tri(base, base + 3, base + 2); }
    }
    /** A bent grass blade: a tapered strip of `rows` segments at (x, z) with the given height, width and bend direction. */
    blade(x: number, z: number, height: number, width: number, angle: number, bend: number, rows = 3): void {
        const base = this.pos.length / 3;
        const dx = Math.cos(angle), dz = Math.sin(angle);
        const bx = Math.cos(angle + 1.2), bz = Math.sin(angle + 1.2);
        for (let j = 0; j <= rows; j++) {
            const t = j / rows;
            const w = width * (1 - t * 0.92) * 0.5;
            const off = bend * t * t * height;
            const cx = x + bx * off, cz = z + bz * off, cy = height * t - off * 0.2 * t;
            // Normals lean up so that the blades light like a meadow.
            this.vertex(cx - dx * w, cy, cz - dz * w, -dz * 0.4, 0.9, dx * 0.4, 0, t);
            this.vertex(cx + dx * w, cy, cz + dz * w, -dz * 0.4, 0.9, dx * 0.4, 1, t);
        }
        for (let j = 0; j < rows; j++) {
            const a = base + j * 2, b = a + 1, c = a + 2, d = a + 3;
            this.tri(a, b, c);
            this.tri(b, d, c);
        }
    }
}

function hash(i: number, j: number, seed: number): number {
    let h = Math.imul(i + 1, 374761393) ^ Math.imul(j + 7, 668265263) ^ Math.imul(seed + 3, 2147483647);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}

function leafTexture(a: [number, number, number], b: [number, number, number]): DataTexture {
    // A vertical gradient (dark at the base, light at the tip) with a bit of noise.
    const w = 8, h = 16;
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const t = y / (h - 1), n = 0.9 + 0.2 * hash(x, y, 4);
            const o = (y * w + x) * 4;
            data[o] = Math.round(Math.min(1, (a[0] + (b[0] - a[0]) * t) * n) * 255);
            data[o + 1] = Math.round(Math.min(1, (a[1] + (b[1] - a[1]) * t) * n) * 255);
            data[o + 2] = Math.round(Math.min(1, (a[2] + (b[2] - a[2]) * t) * n) * 255);
            data[o + 3] = 255;
        }
    }
    const t = new DataTexture(data, w, h);
    t.colorSpace = "srgb";
    t.wrapS = t.wrapT = "clamp";
    return t;
}

/** A leaf with a cut-out outline (alpha) and veins: 32 x 32 texels, the leaf lies along v. */
function leafCardTexture(): DataTexture {
    const n = 32;
    const data = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            const u = (x + 0.5) / n * 2 - 1, v = (y + 0.5) / n;
            // Outline: widest at a third of the length, pointed tip, narrow base.
            const width = Math.sin(Math.PI * Math.pow(v, 0.7)) * 0.95;
            const inside = Math.abs(u) <= width && v > 0.02 && v < 0.98;
            const vein = Math.abs(u) < 0.06 || Math.abs(Math.abs(u) - (v * 0.9 + 0.1) * 0.55) < 0.05 && v > 0.15;
            const shade = 0.8 + 0.4 * hash(x, y, 31) * 0.5 + (vein ? 0.25 : 0) - Math.abs(u) * 0.15;
            const o = (y * n + x) * 4;
            data[o] = Math.round(Math.min(1, 0.26 * shade) * 255);
            data[o + 1] = Math.round(Math.min(1, 0.5 * shade) * 255);
            data[o + 2] = Math.round(Math.min(1, 0.14 * shade) * 255);
            data[o + 3] = inside ? 255 : 0;
        }
    }
    const t = new DataTexture(data, n, n);
    t.colorSpace = "srgb";
    t.wrapS = t.wrapT = "clamp";
    return t;
}

/** A float attribute as a packed array. */
/** Ready made species: "conifer", "broadleaf", "grass", "rock", "bush", "canopy" (a tree whose crown is alpha cut-out leaf cards: light falls through the gaps). */
export function createSpecies(kind: "conifer" | "broadleaf" | "grass" | "rock" | "bush" | "canopy", overrides: Partial<VegetationSpecies> = {}): VegetationSpecies {
    const bark = new MeshStandardMaterial({ color: 0x6b4e35, roughness: 0.95 });
    let s: VegetationSpecies;
    if (kind === "conifer") {
        const foliage = new MeshStandardMaterial({ color: 0x4f8f45, roughness: 0.85 });
        foliage.side = DoubleSide;
        const trunk = new MeshBuilder();
        trunk.cone(0, 0, 0, 3.2, 0.28, 0.18, 8);
        const crown = new MeshBuilder();
        for (let i = 0; i < 5; i++) crown.cone(0, 1.6 + i * 1.7, 0, 4.4 + i * 1.7, 2.3 - i * 0.38, 0.12, 11, 0.12, 10 + i);
        const far = new MeshBuilder();
        far.cone(0, 1.2, 0, 10.5, 2.2, 0.15, 7);
        s = {
            name: "conifer", near: [{ near: trunk.build(), material: bark }, { near: crown.build(), material: foliage }], far: { near: far.build(), material: foliage },
            spacing: 6, probability: 0.7, maxHeight: 200, minNormalY: 0.82, clusterScale: 260, clusterThreshold: 0.5, scale: [0.8, 1.5],
            lodDistance: 140, maxDistance: 900, castShadow: true, windLean: 0.012, capacity: 20000, sink: 0.1,
        };
    } else if (kind === "broadleaf") {
        const leaves = new MeshStandardMaterial({ color: 0x5f9a3c, roughness: 0.8 });
        const trunk = new MeshBuilder();
        trunk.cone(0, 0, 0, 3.6, 0.32, 0.2, 8);
        const crown = new MeshBuilder();
        const blobs: [number, number, number, number][] = [[0, 5.2, 0, 2.4], [1.4, 4.5, 0.6, 1.7], [-1.3, 4.7, -0.5, 1.8], [0.3, 6.6, -0.4, 1.6], [-0.2, 4.4, 1.4, 1.6]];
        blobs.forEach(([x, y, z, r], i) => crown.blob(x, y, z, r, r * 0.85, r, 20 + i, 0.22));
        const far = new MeshBuilder();
        far.blob(0, 5, 0, 3, 2.6, 3, 40, 0.15, 7, 5);
        far.cone(0, 0, 0, 3.4, 0.3, 0.2, 5);
        s = {
            name: "broadleaf", near: [{ near: trunk.build(), material: bark }, { near: crown.build(), material: leaves }], far: { near: far.build(), material: leaves },
            spacing: 9, probability: 0.55, maxHeight: 110, minNormalY: 0.85, clusterScale: 180, clusterThreshold: 0.45, scale: [0.8, 1.4],
            lodDistance: 120, maxDistance: 800, castShadow: true, windLean: 0.01, capacity: 12000, sink: 0.1,
        };
    } else if (kind === "canopy") {
        const leaves = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.75, map: leafCardTexture() });
        leaves.alphaTest = 0.5;
        leaves.side = DoubleSide;
        const solid = new MeshStandardMaterial({ color: 0x3f6b2a, roughness: 0.85 });
        const trunk = new MeshBuilder();
        trunk.cone(0, 0, 0, 4.4, 0.3, 0.12, 8);
        const crown = new MeshBuilder();
        for (let i = 0; i < 150; i++) {
            const a = hash(i, 1, 77) * Math.PI * 2, c = hash(i, 2, 77) * 2 - 1, r = 0.3 + 0.7 * Math.cbrt(hash(i, 3, 77)), sn = Math.sqrt(1 - c * c);
            const px = sn * Math.cos(a) * r * 2.9, py = 5.4 + c * r * 2.4, pz = sn * Math.sin(a) * r * 2.9;
            crown.card(px, py, pz, 0.95, 1.3, hash(i, 4, 77) * Math.PI * 2, (hash(i, 5, 77) - 0.5) * 1.8, px, (py - 5.4) * 0.8, pz);
        }
        const far = new MeshBuilder();
        far.blob(0, 5.2, 0, 2.7, 2.3, 2.7, 80, 0.15, 7, 5);
        far.cone(0, 0, 0, 3.4, 0.3, 0.2, 5);
        s = {
            name: "canopy", near: [{ near: trunk.build(), material: bark }, { near: crown.build(), material: leaves }], far: { near: far.build(), material: solid },
            spacing: 9, probability: 0.55, maxHeight: 110, minNormalY: 0.85, clusterScale: 180, clusterThreshold: 0.45, scale: [0.8, 1.4],
            lodDistance: 120, maxDistance: 800, castShadow: true, windLean: 0.01, capacity: 12000, sink: 0.1,
        };
    } else if (kind === "bush") {
        const leaves = new MeshStandardMaterial({ color: 0x4a7a3a, roughness: 0.85 });
        const b = new MeshBuilder();
        for (let i = 0; i < 4; i++) b.blob(Math.cos(i * 1.7) * 0.45, 0.55, Math.sin(i * 1.7) * 0.45, 0.7, 0.55, 0.7, 60 + i, 0.25, 8, 6);
        const far = new MeshBuilder();
        far.blob(0, 0.5, 0, 1, 0.6, 1, 70, 0.1, 6, 4);
        s = {
            name: "bush", near: [{ near: b.build(), material: leaves }], far: { near: far.build(), material: leaves }, spacing: 5, probability: 0.5, maxHeight: 150,
            minNormalY: 0.8, clusterScale: 90, clusterThreshold: 0.45, scale: [0.7, 1.6], lodDistance: 100, maxDistance: 400, castShadow: false, windLean: 0.02, capacity: 12000,
        };
    } else if (kind === "grass") {
        const mat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, map: leafTexture([0.07, 0.14, 0.04], [0.42, 0.55, 0.17]) });
        mat.side = DoubleSide;
        const clump = new MeshBuilder();
        for (let i = 0; i < 9; i++) {
            const a = hash(i, 1, 5) * Math.PI * 2, r = hash(i, 2, 5) * 0.16;
            clump.blade(Math.cos(a) * r, Math.sin(a) * r, 0.35 + hash(i, 3, 5) * 0.3, 0.05 + hash(i, 4, 5) * 0.03, a * 3.1, 0.25 + hash(i, 5, 5) * 0.5);
        }
        const far = new MeshBuilder();
        for (let i = 0; i < 3; i++) far.blade(Math.cos(i * 2.1) * 0.08, Math.sin(i * 2.1) * 0.08, 0.5, 0.14, i * 2.1, 0.3, 1);
        s = {
            name: "grass", near: [{ near: clump.build(), material: mat }], far: { near: far.build(), material: mat }, spacing: 0.8, probability: 0.85, maxHeight: 190,
            minNormalY: 0.85, clusterScale: 22, clusterThreshold: 0, scale: [0.8, 1.5], lodDistance: 25, maxDistance: 55, castShadow: false, windLean: 0.35, capacity: 60000,
            windDistance: 55, rayDistance: 14,
        };
    } else {
        const stone = new MeshStandardMaterial({ color: 0x77726a, roughness: 0.9 });
        const b = new MeshBuilder();
        b.blob(0, 0.4, 0, 0.9, 0.55, 0.8, 90, 0.28, 9, 7);
        const far = new MeshBuilder();
        far.blob(0, 0.4, 0, 0.9, 0.55, 0.8, 90, 0.2, 6, 4);
        s = {
            name: "rock", near: [{ near: b.build(), material: stone }], far: { near: far.build(), material: stone }, spacing: 14, probability: 0.4, maxHeight: 280,
            minNormalY: 0.5, clusterScale: 120, clusterThreshold: 0.35, scale: [0.6, 3.2], lodDistance: 150, maxDistance: 600, castShadow: true, windLean: 0, capacity: 6000, sink: 0.25,
        };
    }
    const layers: Record<string, VegetationSpecies["densityLayer"]> = {
        conifer: "canopy", broadleaf: "canopy", canopy: "canopy", bush: "shrubs", grass: "herbs",
    };
    return { ...s, densityLayer: layers[kind], contactDepth: kind === "grass" ? 0.045 : 0.18, ...overrides };
}

export function legacyStyle() {
    return { variation: true, contactColor: new Color(0x5c4730) };
}


export function legacySpecies(): VegetationSpecies[] {
    return (["conifer", "broadleaf", "bush", "grass", "rock"] as const).map(kind => createSpecies(kind));
}
