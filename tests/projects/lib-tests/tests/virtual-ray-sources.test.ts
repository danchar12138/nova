import { BufferAttribute, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
import { native } from "nova-native";
import { describe, expect, it } from "nova/test";

function verifyTerrain(mesh: VirtualMesh): void {
    for (const proxy of [mesh.referenceMesh()!, mesh.rayProxy(128)!, ...mesh.rayProxies(0, 0, 20)]) {
        const position = proxy.geometry.getAttribute("position")!, uv = proxy.geometry.getAttribute("uv");
        expect(!!uv).toBe(true);
        expect(uv!.count).toBe(position.count);
        expect(uv!.itemSize).toBe(2);
        for (let i = 0; i < position.count; i++) {
            expect(Math.abs(uv!.getX(i) - (position.getX(i) + 1) / 2)).toBeLessThan(0.000001);
            expect(Math.abs(uv!.getY(i) - (position.getZ(i) + 1) / 2)).toBeLessThan(0.000001);
        }
    }
}

describe("virtual ray sources", () => {
    it("preserves analytic terrain UVs for full and reduced ray geometry", () => {
        const geo = VirtualGeometry.bake(".nova/vg/terrain117.nvg", [{ kind: "terrain", seed: 3, triangles: 512 }], { threads: 1 });
        try {
            const mesh = new VirtualMesh(geo, 0);
            mesh.rayLodTriangles = [72];
            verifyTerrain(mesh);
        } finally { geo.dispose(); }
    });
    it("returns coherent procedural streams and retains the legacy individual fields", () => {
        for (const kind of ["rock", "terrain", "knot"]) {
            const packed = native.vgRaySource(kind, 31, 1024);
            for (const part of ["positions", "normals", "indices", "uvs"] as const) {
                const old = native.vgProxyMesh(kind, 31, 1024, part);
                expect(Array.from(new Uint8Array(packed[part]!))).toEqual(Array.from(new Uint8Array(old)));
            }
            const vertices = packed.positions!.byteLength / 12;
            const uv = new Float32Array(packed.uvs!);
            expect(uv.length).toBe(vertices * 2);
            expect(uv.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
            expect(Math.max(...uv)).toBeGreaterThan(0.5);
            expect(new Uint32Array(packed.indices!).every((v) => v < vertices)).toBe(true);
        }
    });
    it("remaps arbitrary authored attributes once and matches individual compacted outputs", () => {
        const source = new SphereGeometry(1, 20, 16);
        const positions = source.getAttribute("position")!.array, indices = Uint32Array.from(source.index!.array);
        const marker = Float32Array.from({ length: source.vertexCount }, (_, i) => i + 0.25);
        source.setAttribute("marker", new BufferAttribute(marker, 1));
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/remap117.nvg", [source], { threads: 1 });
        try {
            for (const target of [40, 180, 1000]) {
                const remap = native.vgRayRemap(positions, indices, target);
                for (const part of ["indices", "sourceVertices"] as const) {
                    const single = native.vgSimplifyMesh(positions, new Float32Array(0), indices, target, part);
                    expect(Array.from(new Uint32Array(remap[part]!))).toEqual(Array.from(new Uint32Array(single)));
                }
                if (target < indices.length / 3) {
                    const proxy = new VirtualMesh(geo, 0).rayProxy(target)!;
                    const actual = proxy.geometry.getAttribute("marker")!.array;
                    expect(Array.from(actual)).toEqual(Array.from(new Uint32Array(remap.sourceVertices!), (i) => marker[i]!));
                }
            }
        } finally { geo.dispose(); }
    });
    it("rejects invalid combined requests and allows corrected retry", () => {
        const positions = new Float32Array([0,0,0, 1,0,0, 0,1,0]);
        const indices = new Uint32Array([0, 1, 2]);
        expect(() => native.vgRaySource("invalid", 3, 16)).toThrow("unknown procedural mesh kind");
        expect(() => native.vgRaySource("terrain", 3, 7)).toThrow("at least 8");
        expect(() => native.vgRayRemap(positions, indices, 0)).toThrow("positive");
        expect(() => native.vgRayRemap(positions, new Uint32Array([0, 1, 3]), 1)).toThrow("beyond");
        expect(() => native.vgRayRemap(positions, new Uint32Array(0), 1)).toThrow("triples");
        expect(Array.from(new Uint32Array(native.vgRayRemap(positions, indices, 1).indices!))).toEqual([0, 1, 2]);
    });
});
