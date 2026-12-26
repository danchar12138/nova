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
    it("keys ordered meshes and the actual input positions", () => {
        const a = new PlaneGeometry(1, 1), b = new PlaneGeometry(2, 2);
        function key(first: PlaneGeometry, second: PlaneGeometry): string {
            const geometry = VirtualGeometry.bakeMeshes(".nova/vg/order.nvg", [first, second]);
            try { return geometry.path; } finally { geometry.dispose(); }
        }
        const first = key(a, b), swapped = key(b, a);
        a.getAttribute("position")!.array[0] = 0.25;
        expect(new Set([first, swapped, key(a, b)]).size).toBe(3);
    });
    it("keeps the raster table and the actual generated ray source together after an edit", () => {
        const path = ".nova/vg/reuse116.nvg";
        const first = VirtualGeometry.bakeMeshes(path, [new PlaneGeometry(2, 2, 8, 8)]);
        const edited = VirtualGeometry.bakeMeshes(path, [new PlaneGeometry(2, 2, 32, 32)]);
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
    it("cleans failed staging files and allows a corrected request", () => {
        const path = ".nova/vg/retry116.nvg";
        const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const empty = new Float32Array(0);
        const request = (last: number) => native.vgBakeMeshes(path, pos, empty, empty, new Uint32Array([0, 1, last]), [3], [3], false, 1);
        fails(() => request(3));
        expect(list(".nova/vg").filter((name) => name.startsWith("retry116-") && name.endsWith(".tmp"))).toEqual([]);
        expect(request(2).meshes).toBe(1);
        expect(request(2).cached).toBe(true);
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
