// Procedural builders produce closed, outward facing meshes; noise has the documented ranges.
import { BufferGeometry, extrude, lathe, lsystem, lsystemGeometry, noise, sdf, sdfToGeometry, tube, mergeGeometries } from "nova";
import { describe, expect, it } from "nova/test";

/** Signed volume of a closed triangle mesh (positive when the faces point outward) and the number of boundary edges (0 when closed). */
function analyze(g: BufferGeometry, byIndex = false): { volume: number; open: number } {
    const p = g.getAttribute("position")!, idx = g.index!.array;
    let v = 0;
    const edges = new Map<string, number>();
    for (let i = 0; i < idx.length; i += 3) {
        const a = idx[i]!, b = idx[i + 1]!, c = idx[i + 2]!;
        const ax = p.getX(a), ay = p.getY(a), az = p.getZ(a), bx = p.getX(b), by = p.getY(b), bz = p.getZ(b), cx = p.getX(c), cy = p.getY(c), cz = p.getZ(c);
        v += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
        // positions can be duplicated across seams: key edges by coordinates
        const key = (i1: number, i2: number): string => {
            if (byIndex) return i1 < i2 ? `${i1}|${i2}` : `${i2}|${i1}`;
            const k1 = `${p.getX(i1).toFixed(4)},${p.getY(i1).toFixed(4)},${p.getZ(i1).toFixed(4)}`, k2 = `${p.getX(i2).toFixed(4)},${p.getY(i2).toFixed(4)},${p.getZ(i2).toFixed(4)}`;
            return k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
        };
        for (const [i1, i2] of [[a, b], [b, c], [c, a]] as const) edges.set(key(i1, i2), (edges.get(key(i1, i2)) ?? 0) + 1);
    }
    let open = 0;
    for (const n of edges.values()) if (n !== 2) open++;
    return { volume: v, open };
}

describe("procgen meshes", () => {
    it("an SDF sphere extracts to a closed mesh with the right volume and outward faces", () => {
        const g = sdfToGeometry(sdf.sphere(1), { min: [-1.5, -1.5, -1.5], max: [1.5, 1.5, 1.5], resolution: 40 });
        const r = analyze(g, true);
        expect(r.open).toBe(0);
        expect(Math.abs(r.volume / ((4 / 3) * Math.PI) - 1) < 0.05).toBe(true);
    });

    it("CSG: a box with a cylinder cut out is smaller than the box, and the smooth union is bigger than the plain one", () => {
        const box = sdf.box(0.5, 0.5, 0.5), hole = sdf.cylinder(0.25, 1);
        const opts = { min: [-1, -1, -1] as const, max: [1, 1, 1] as const, resolution: 48 };
        const vBox = analyze(sdfToGeometry(box, opts)).volume;
        const cut = analyze(sdfToGeometry(sdf.subtract(box, hole), opts), true);
        expect(cut.volume < vBox * 0.9).toBe(true);
        expect(cut.open).toBe(0);
        const a = sdf.sphere(0.5), b = sdf.translate(sdf.sphere(0.5), 0.7, 0, 0);
        const o2 = { min: [-1.5, -1, -1] as const, max: [2, 1, 1] as const, resolution: 48 };
        expect(analyze(sdfToGeometry(sdf.smoothUnion(a, b, 0.4), o2)).volume > analyze(sdfToGeometry(sdf.union(a, b), o2)).volume).toBe(true);
    });

    it("extrude, lathe and tube produce closed outward meshes", () => {
        const prism = extrude([[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]], 3);   // L shape, area 3
        const p = analyze(prism);
        expect(Math.abs(p.volume - 9) < 1e-4).toBe(true);
        expect(p.open).toBe(0);
        const vase = lathe([[0.001, 0], [1, 0], [1, 2], [0.001, 2]], 32);
        const v = analyze(vase);
        expect(v.volume > 0).toBe(true);
        expect(Math.abs(v.volume / (Math.PI * 2) - 1) < 0.03).toBe(true);
        const t = analyze(tube([[0, 0, 0], [0, 1, 0], [0, 2, 0]], 0.5, 12));
        expect(t.volume > 0).toBe(true);
        expect(t.open).toBe(0);
    });

    it("L-systems rewrite and grow geometry", () => {
        expect(lsystem("A", { A: "AB", B: "A" }, 4)).toBe("ABAABABA");
        const g = lsystemGeometry(lsystem("F", { F: "F[+F]F[-F]F" }, 2), { angle: 30, length: 0.3 });
        expect(g.vertexCount > 100).toBe(true);
        expect(mergeGeometries([g, g]).vertexCount).toBe(g.vertexCount * 2);
    });
});

describe("noise", () => {
    it("is deterministic, bounded and seed dependent", () => {
        expect(noise.perlin3(1.3, 2.7, -0.4, 5)).toBe(noise.perlin3(1.3, 2.7, -0.4, 5));
        expect(noise.perlin3(1.3, 2.7, -0.4, 5)).not.toBe(noise.perlin3(1.3, 2.7, -0.4, 6));
        let lo = 9, hi = -9;
        for (let i = 0; i < 4000; i++) {
            const v = noise.fbm3(i * 0.137, i * 0.071, i * 0.029, { seed: 3 });
            lo = Math.min(lo, v); hi = Math.max(hi, v);
        }
        expect(lo >= -1.01 && hi <= 1.01 && hi - lo > 0.6).toBe(true);
        expect(noise.perlin3(3, 4, 5, 1)).toBe(0);     // lattice points of gradient noise are zero
        const w = noise.worley3(0.3, 0.6, 0.9, 2);
        expect(w.f1 >= 0 && w.f1 <= w.f2).toBe(true);
    });
});
