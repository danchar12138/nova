import { BufferAttribute, BufferGeometry, PlaneGeometry, VirtualGeometry, VirtualMesh } from "nova";
import { native } from "nova-native";
import { list } from "nova/fs";
import { describe, expect, it } from "nova/test";

function part(indices: number[]): BufferGeometry {
    const g = new PlaneGeometry(2, 2);
    g.setIndex(indices);
    return g;
}
function bake(first: number[], second: number[], compress = false, threads = 1): VirtualGeometry {
    return VirtualGeometry.bakeMeshes(".nova/vg/partition116.nvg", [part(first), part(second)], { threads, compress });
}
function fails(fn: () => unknown): void {
    let code = "";
    try { fn(); } catch (e) { code = (e as {code: string}).code; }
    expect(code).toBe("NV-ASSET-0001");
}

describe("virtual bake identity", () => {
    it("distinguishes kind, seed, triangle request, compression and order but not worker count", () => {
        const path = ".nova/vg/identity116.nvg";
        const request = (kinds: string[], seeds: number[], triangles: number[], compress: boolean, threads: number) =>
            native.vgBakeProcedural(path, kinds, seeds, triangles, compress, threads);
        const a = request(["rock", "terrain"], [7, 2], [512, 128], false, 1);
        const again = request(["rock", "terrain"], [7, 2], [512, 128], false, 2);
        expect(again.cached).toBe(true);
        expect(again.path).toBe(a.path);
        const variants = [a, request(["terrain", "rock"], [2, 7], [128, 512], false, 1),
            request(["rock", "terrain"], [8, 2], [512, 128], false, 1),
            request(["knot", "terrain"], [7, 2], [512, 128], false, 1),
            request(["rock", "terrain"], [7, 2], [512, 128], true, 1),
            request(["rock", "terrain"], [7, 2], [1024, 128], false, 1)];
        expect(new Set(variants.map((v) => v.path)).size).toBe(variants.length);
        fails(() => request(["invalid", "terrain"], [7, 2], [512, 128], false, 1));
        fails(() => request(["rock", "terrain"], [7, 2], [1, 128], false, 1));
        expect(request(["rock", "terrain"], [7, 2], [512, 128], false, 1).cached).toBe(true);
    });
    it("keeps the raster table and the actual generated ray source together after an edit", () => {
        const path = ".nova/vg/reuse116.nvg";
        const first = VirtualGeometry.bake(path, [{ kind: "rock", seed: 2, triangles: 128 }]);
        const edited = VirtualGeometry.bake(path, [{ kind: "rock", seed: 3, triangles: 2048 }]);
        try {
            expect(first.meshes[0]!.triangles).toBeLessThan(edited.meshes[0]!.triangles);
            expect(new VirtualMesh(edited, 0).referenceMesh()!.geometry.indexCount).toBe(edited.meshes[0]!.triangles * 3);
            expect(new VirtualMesh(first, 0).referenceMesh()!.geometry.indexCount).toBe(first.meshes[0]!.triangles * 3);
            const opened = VirtualGeometry.open(edited.path);
            try { expect(opened.triangles).toBe(edited.triangles); } finally { opened.dispose(); }
        } finally { first.dispose(); edited.dispose(); }
    });
    it("distinguishes mesh index partitions with identical concatenated data", () => {
        const a = [0, 2, 1], b = [1, 2, 3], c = [0, 2, 3];
        const left = bake(a, [...b, ...c]);
        const right = bake([...a, ...b], c);
        try {
            expect(left.meshes.map((m) => m.triangles)).toEqual([1, 2]);
            expect(right.meshes.map((m) => m.triangles)).toEqual([2, 1]);
            expect(left.path === right.path).toBe(false);
        } finally { left.dispose(); right.dispose(); }
    });
    it("keys authored compression independently and reuses identical parallel input", () => {
        const a = [0, 2, 1], b = [1, 2, 3];
        const raw = bake(a, b), packed = bake(a, b, true), again = bake(a, b, false, 2);
        try {
            expect(raw.path === packed.path).toBe(false);
            expect(raw.path).toBe(again.path);
        } finally { raw.dispose(); packed.dispose(); again.dispose(); }
    });
    it("rejects invalid requests before a cached hit or integer conversion", () => {
        const path = ".nova/vg/invalid116.nvg";
        const call = (seed: number, triangles: number) => VirtualGeometry.bake(path, [{ kind: "terrain", seed, triangles }], { threads: 1 }).dispose();
        call(2, 128);
        for (const seed of [NaN, Infinity, -1, 2.5, 0x100000002]) fails(() => call(seed, 128));
        for (const triangles of [0, 2, NaN, 99.5, Infinity, 0x100000080]) fails(() => call(2, triangles));
        fails(() => VirtualGeometry.bake(path, [], {threads: 1}).dispose());
        call(2, 128);
    });
    it("cleans failed staging files and allows a corrected request", () => {
        const path = ".nova/vg/retry116.nvg";
        fails(() => native.vgBakeProcedural(path, ["rock", "bad"], [2, 3], [128, 128], false, 2));
        expect(list(".nova/vg").filter((name) => name.startsWith("retry116-") && name.endsWith(".tmp"))).toEqual([]);
        const result = native.vgBakeProcedural(path, ["rock", "knot"], [2, 3], [128, 128], false, 2);
        expect(result.meshes).toBe(2);
    });
    it("rejects malformed UV streams before packing and permits repair", () => {
        const g = new PlaneGeometry(1, 1);
        g.setAttribute("uv", new BufferAttribute(new Float32Array(g.vertexCount), 1));
        fails(() => VirtualGeometry.bakeMeshes(".nova/vg/uv116.nvg", [g], {threads: 1}).dispose());
        g.setAttribute("uv", new BufferAttribute(new Float32Array(g.vertexCount * 2), 2));
        for (const value of [65505, -65505, Infinity, NaN]) {
            g.getAttribute("uv")!.array[1] = value;
            fails(() => VirtualGeometry.bakeMeshes(".nova/vg/uv116.nvg", [g], {threads: 1}).dispose());
        }
        g.getAttribute("uv")!.array[1] = 0;
        VirtualGeometry.bakeMeshes(".nova/vg/uv116.nvg", [g], {threads: 1}).dispose();
    });
});
