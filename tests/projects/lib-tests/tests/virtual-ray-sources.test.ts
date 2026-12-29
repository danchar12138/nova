import { BufferAttribute, PlaneGeometry, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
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
        const grid = new PlaneGeometry(2, 2, 16, 16);
        const uv = grid.getAttribute("uv")!, pos = grid.getAttribute("position")!;
        for (let i = 0; i < pos.count; ++i) {
            pos.array.set([2 * uv.getX(i) - 1, 0, 2 * uv.getY(i) - 1], 3 * i);
            grid.getAttribute("normal")!.array.set([0, 1, 0], 3 * i);
        }
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/grid117.nvg", [grid], { threads: 1 });
        try {
            const mesh = new VirtualMesh(geo, 0);
            mesh.rayLodTriangles = [72];
            verifyTerrain(mesh);
        } finally { geo.dispose(); }
    });
    it("maps the selected source vertices and compact indices in one call", () => {
        const source = new SphereGeometry(1, 20, 16);
        source.deleteAttribute("tangent");
        const positions = source.getAttribute("position")!.array, indices = Uint32Array.from(source.index!.array);
        const marker = Float32Array.from({length:source.vertexCount}, (_,i) => i + .25);
        source.setAttribute("marker",new BufferAttribute(marker,1));
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/remap117.nvg",[source],{threads:1});
        try {
            const mesh = new VirtualMesh(geo,0);
            for (const target of [40,180]) {
                const remap = native.vgRayRemap(positions,indices,target,source.getAttribute("normal")!.array,
                    source.getAttribute("uv")!.array,0,new Float32Array(0));
                const proxy = mesh.rayProxy(target)!.geometry;
                const ids = new Uint32Array(remap.sourceVertices!);
                expect(Array.from(proxy.index!.array)).toEqual(Array.from(new Uint32Array(remap.indices!)));
                expect(Array.from(proxy.getAttribute("marker")!.array)).toEqual(Array.from(ids,i=>marker[i]!));
                const pos = proxy.getAttribute("position")!;
                for (let i=0; i<ids.length; i++) expect(pos.getX(i)).toBe(positions[3*ids[i]!]!);
            }
        } finally { geo.dispose(); }
    });
    it("rejects malformed streams and allows corrected retry", () => {
        const positions = new Float32Array([0,0,0, 1,0,0, 0,1,0]);
        const indices = new Uint32Array([0,1,2]), empty = new Float32Array(0);
        const remap = (idx=indices,target=1,mask=0,data=empty) => native.vgRayRemap(positions,idx,target,empty,empty,mask,data);
        expect(() => remap(indices,0)).toThrow("positive");
        expect(() => remap(new Uint32Array([0,1,3]))).toThrow("beyond");
        expect(() => remap(new Uint32Array(0))).toThrow("triples");
        expect(() => remap(indices,1,8)).toThrow("layout");
        expect(() => remap(indices,1,2,new Float32Array(11))).toThrow("layout");
        expect(() => remap(indices,1,2,new Float32Array(12).fill(NaN))).toThrow("non-finite");
        expect(Array.from(new Uint32Array(remap().indices!))).toEqual([0,1,2]);
    });
});
