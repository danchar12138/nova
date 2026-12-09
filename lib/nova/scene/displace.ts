// Displacement baked into geometry (Q9, ADR 0032): subdivides a mesh where its edges are long and moves the vertices along their normals by a height
// function or a height image. The result is an ordinary BufferGeometry with real triangles; `VirtualGeometry.bakeDisplaced` turns it into clusters.
import { BufferAttribute, BufferGeometry } from "./geometry";
import { NovaError } from "../errors";

/** A height field as an image: `data` holds `width * height * channels` values, 0..255 for a Uint8Array and 0..1 for anything else. */
export interface HeightImage {
    data: ArrayLike<number>;
    width: number;
    height: number;
    /** Values per texel (default 1). */
    channels?: number;
    /** Which channel is the height (default 0). */
    channel?: number;
    /** The image repeats at its edges (default true); otherwise the edge texels are extended. */
    wrap?: boolean;
}

/** Height 0..1 (or any number: the displacement is `(height - bias) * scale`) at a uv and at the position the vertex had before it moved. */
export type HeightFunction = (u: number, v: number, x: number, y: number, z: number) => number;

/** Options of {@link displaceGeometry}. */
export interface DisplaceOptions {
    /** The height field: a function of the uv and the original position, or an image sampled bilinearly at the uv. */
    height: HeightFunction | HeightImage;
    /** Distance a vertex moves for a height of 1, in the units of the geometry. */
    scale: number;
    /** The height that does not move the surface (default 0.5: half of the relief goes in, half out). */
    bias?: number;
    /** Edges longer than this are split until none is (default: a tenth of the largest side of the bounding box). Smaller values give finer relief and more triangles. */
    maxEdge?: number;
    /** Stops subdividing at this many triangles (default 8 million). */
    maxTriangles?: number;
}

/** What {@link displaceGeometry} did (`stats` of the result, for tests and logs). */
export interface DisplaceStats {
    sourceTriangles: number;
    triangles: number;
    vertices: number;
    passes: number;
    /** The triangle budget stopped the subdivision before every edge was short enough. */
    limited: boolean;
}

function sampler(image: HeightImage): (u: number, v: number) => number {
    const { width: w, height: h } = image;
    const channels = image.channels ?? 1, channel = image.channel ?? 0, wrap = image.wrap ?? true;
    const norm = image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray ? 1 / 255 : 1;
    if (image.data.length < w * h * channels) throw new NovaError("NV-ASSET-0001", `displaceGeometry: height image of ${w} x ${h} x ${channels} needs ${w * h * channels} values, got ${image.data.length}`);
    const at = (x: number, y: number): number => {
        if (wrap) { x = ((x % w) + w) % w; y = ((y % h) + h) % h; } else { x = Math.min(w - 1, Math.max(0, x)); y = Math.min(h - 1, Math.max(0, y)); }
        return image.data[(y * w + x) * channels + channel]! * norm;
    };
    return (u, v) => {
        const fx = u * w - 0.5, fy = v * h - 0.5;
        const x0 = Math.floor(fx), y0 = Math.floor(fy);
        const tx = fx - x0, ty = fy - y0;
        return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
    };
}

/**
 * Subdivides `source` until no edge is longer than `options.maxEdge` (a split edge gets the same new vertex in both triangles that share it, so there are
 * no cracks), then moves every vertex along its normal by `(height - bias) * scale` and recomputes smooth normals from the new surface. Needs `position`
 * and an index; `uv` is needed for image heights (and passed to height functions); `normal` is computed when missing. Bake the result with
 * {@link VirtualGeometry.bakeMeshes} or use {@link VirtualGeometry.bakeDisplaced}, which does both and keeps the work out of the frame.
 * With uv seams, give the height a continuous value at the seam (a repeating image or a function of the position) so the two sides move together.
 *
 * @example
 * const wall = displaceGeometry(new PlaneGeometry(4, 3, 4, 3), { height: (u, v) => Math.sin(u * 40) * Math.sin(v * 30) * 0.5 + 0.5, scale: 0.08, maxEdge: 0.02 });
 * scene.add(new Mesh(wall, new MeshStandardMaterial()));   // about 120 000 triangles of real relief
 */
export function displaceGeometry(source: BufferGeometry, options: DisplaceOptions): BufferGeometry & { displaceStats: DisplaceStats } {
    const position = source.getAttribute("position");
    if (!position || position.itemSize !== 3) throw new NovaError("NV-ASSET-0001", "displaceGeometry: the geometry has no position attribute");
    const count = position.count;
    const srcIndex = source.index ? Uint32Array.from(source.index.array as ArrayLike<number>) : Uint32Array.from({ length: count }, (_, k) => k);
    if (!source.getAttribute("normal")) source = source.clone().computeVertexNormals();
    const normalAttr = source.getAttribute("normal")!;
    const uvAttr = source.getAttribute("uv");
    if (typeof options.height !== "function" && !uvAttr) throw new NovaError("NV-ASSET-0001", "displaceGeometry: an image height needs a uv attribute");
    const height = typeof options.height === "function" ? options.height : (() => { const s = sampler(options.height as HeightImage); return (u: number, v: number) => s(u, v); })();
    const bias = options.bias ?? 0.5;

    const bounds = source.computeBoundingBox();
    const sizeMax = Math.max(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, bounds.max.z - bounds.min.z);
    const maxEdge = options.maxEdge ?? sizeMax / 10;
    if (!(maxEdge > 0)) throw new NovaError("NV-ASSET-0001", "displaceGeometry: maxEdge must be positive");
    const maxTriangles = options.maxTriangles ?? 8_000_000;
    const maxEdge2 = maxEdge * maxEdge;

    // Growable vertex arrays (position, normal, uv).
    let capacity = Math.max(count * 2, 1024);
    let pos = new Float32Array(capacity * 3), nor = new Float32Array(capacity * 3), uv = new Float32Array(capacity * 2);
    let vcount = count;
    for (let i = 0; i < count; i++) {
        pos[i * 3] = position.getX(i); pos[i * 3 + 1] = position.getY(i); pos[i * 3 + 2] = position.getZ(i);
        nor[i * 3] = normalAttr.getX(i); nor[i * 3 + 1] = normalAttr.getY(i); nor[i * 3 + 2] = normalAttr.getZ(i);
        if (uvAttr) { uv[i * 2] = uvAttr.getX(i); uv[i * 2 + 1] = uvAttr.getY(i); }
    }
    const grow = (): void => {
        capacity *= 2;
        const p = new Float32Array(capacity * 3), n = new Float32Array(capacity * 3), t = new Float32Array(capacity * 2);
        p.set(pos); n.set(nor); t.set(uv);
        pos = p; nor = n; uv = t;
    };
    const mid = (a: number, b: number): number => {
        if (vcount >= capacity) grow();
        const m = vcount++;
        for (let k = 0; k < 3; k++) { pos[m * 3 + k] = (pos[a * 3 + k]! + pos[b * 3 + k]!) * 0.5; nor[m * 3 + k] = nor[a * 3 + k]! + nor[b * 3 + k]!; }
        const l = Math.hypot(nor[m * 3]!, nor[m * 3 + 1]!, nor[m * 3 + 2]!) || 1;
        nor[m * 3] = nor[m * 3]! / l; nor[m * 3 + 1] = nor[m * 3 + 1]! / l; nor[m * 3 + 2] = nor[m * 3 + 2]! / l;
        uv[m * 2] = (uv[a * 2]! + uv[b * 2]!) * 0.5; uv[m * 2 + 1] = (uv[a * 2 + 1]! + uv[b * 2 + 1]!) * 0.5;
        return m;
    };
    const len2 = (a: number, b: number): number => {
        const dx = pos[a * 3]! - pos[b * 3]!, dy = pos[a * 3 + 1]! - pos[b * 3 + 1]!, dz = pos[a * 3 + 2]! - pos[b * 3 + 2]!;
        return dx * dx + dy * dy + dz * dz;
    };

    let tris: number[] = Array.from(srcIndex);
    const sourceTriangles = tris.length / 3;
    let passes = 0, limited = false;
    for (; passes < 24; passes++) {
        const splits = new Map<number, number>();   // edge (smaller index * 2^26 + larger, vertices stay below 2^26) -> midpoint, only edges that are too long
        const key = (a: number, b: number): number => (a < b ? a * 67108864 + b : b * 67108864 + a);
        let marked = 0;
        for (let t = 0; t < tris.length; t += 3) {
            for (let e = 0; e < 3; e++) {
                const a = tris[t + e]!, b = tris[t + (e + 1) % 3]!;
                const k = key(a, b);
                if (!splits.has(k) && len2(a, b) > maxEdge2) { splits.set(k, -1); marked++; }
            }
        }
        if (marked === 0) break;
        // The triangles each split edge adds are at most one per marked edge side: stop when the budget would be passed.
        if (tris.length / 3 + marked * 2 > maxTriangles) { limited = true; break; }
        const next: number[] = [];
        const m = (a: number, b: number): number => {
            const k = key(a, b);
            let v = splits.get(k);
            if (v === undefined) return -1;
            if (v < 0) { v = mid(a, b); splits.set(k, v); }
            return v;
        };
        for (let t = 0; t < tris.length; t += 3) {
            const a = tris[t]!, b = tris[t + 1]!, c = tris[t + 2]!;
            const ab = m(a, b), bc = m(b, c), ca = m(c, a);
            const mask = (ab >= 0 ? 1 : 0) | (bc >= 0 ? 2 : 0) | (ca >= 0 ? 4 : 0);
            switch (mask) {
                case 0: next.push(a, b, c); break;
                case 7: next.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca); break;
                case 1: next.push(a, ab, c, ab, b, c); break;
                case 2: next.push(a, b, bc, a, bc, c); break;
                case 4: next.push(a, b, ca, ca, b, c); break;
                // Two edges: one corner triangle and a quad split along its shorter diagonal.
                case 3: // ab, bc: corner b
                    next.push(ab, b, bc);
                    if (len2(a, bc) < len2(ab, c)) next.push(a, ab, bc, a, bc, c); else next.push(a, ab, c, ab, bc, c);
                    break;
                case 6: // bc, ca: corner c
                    next.push(bc, c, ca);
                    if (len2(b, ca) < len2(a, bc)) next.push(a, b, ca, b, bc, ca); else next.push(a, b, bc, a, bc, ca);
                    break;
                default: // 5: ca, ab: corner a
                    next.push(ca, a, ab);
                    if (len2(b, ca) < len2(c, ab)) next.push(ab, b, ca, b, c, ca); else next.push(ab, b, c, ab, c, ca);
                    break;
            }
        }
        tris = next;
        if (vcount >= 67108864) throw new NovaError("NV-ASSET-0001", "displaceGeometry: more than 67 million vertices");
    }

    // Displacement along the original normals.
    const out = new Float32Array(vcount * 3);
    for (let i = 0; i < vcount; i++) {
        const x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!;
        const d = (height(uv[i * 2]!, uv[i * 2 + 1]!, x, y, z) - bias) * options.scale;
        out[i * 3] = x + nor[i * 3]! * d; out[i * 3 + 1] = y + nor[i * 3 + 1]! * d; out[i * 3 + 2] = z + nor[i * 3 + 2]! * d;
    }
    // Smooth normals of the new surface; vertices at the same place (uv seams) share the sum so the shading has no seam.
    const sum = new Float32Array(vcount * 3);
    for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t]!, b = tris[t + 1]!, c = tris[t + 2]!;
        const ux = out[b * 3]! - out[a * 3]!, uy = out[b * 3 + 1]! - out[a * 3 + 1]!, uz = out[b * 3 + 2]! - out[a * 3 + 2]!;
        const vx = out[c * 3]! - out[a * 3]!, vy = out[c * 3 + 1]! - out[a * 3 + 1]!, vz = out[c * 3 + 2]! - out[a * 3 + 2]!;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        for (const i of [a, b, c]) { sum[i * 3] = sum[i * 3]! + nx; sum[i * 3 + 1] = sum[i * 3 + 1]! + ny; sum[i * 3 + 2] = sum[i * 3 + 2]! + nz; }
    }
    const weld = new Map<string, number>();
    const q = 1 / Math.max(maxEdge * 1e-3, 1e-7);
    const cell = (i: number): string => `${Math.round(pos[i * 3]! * q)},${Math.round(pos[i * 3 + 1]! * q)},${Math.round(pos[i * 3 + 2]! * q)}`;
    const groups: number[][] = [];
    const groupOf = new Int32Array(vcount);
    for (let i = 0; i < vcount; i++) {
        const k = cell(i);
        let g = weld.get(k);
        if (g === undefined) { g = groups.length; groups.push([0, 0, 0]); weld.set(k, g); }
        groupOf[i] = g;
        const s = groups[g]!;
        s[0] = s[0]! + sum[i * 3]!; s[1] = s[1]! + sum[i * 3 + 1]!; s[2] = s[2]! + sum[i * 3 + 2]!;
    }
    const normals = new Float32Array(vcount * 3);
    for (let i = 0; i < vcount; i++) {
        const s = groups[groupOf[i]!]!;
        const l = Math.hypot(s[0]!, s[1]!, s[2]!) || 1;
        normals[i * 3] = s[0]! / l; normals[i * 3 + 1] = s[1]! / l; normals[i * 3 + 2] = s[2]! / l;
    }

    const result = new BufferGeometry() as BufferGeometry & { displaceStats: DisplaceStats };
    result.setAttribute("position", new BufferAttribute(out, 3));
    result.setAttribute("normal", new BufferAttribute(normals, 3));
    if (uvAttr) result.setAttribute("uv", new BufferAttribute(uv.slice(0, vcount * 2), 2));
    result.setIndex(vcount > 65535 ? new Uint32Array(tris) : new Uint16Array(tris));
    result.displaceStats = { sourceTriangles, triangles: tris.length / 3, vertices: vcount, passes, limited };
    return result;
}
