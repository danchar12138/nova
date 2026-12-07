// VirtualGeometry.bakeMeshes: authored geometry becomes a cluster container; the content hash names the file; the ray proxy is a simplified copy.
import { BoxGeometry, MeshStandardMaterial, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
import { describe, expect, it } from "nova/test";

describe("VirtualGeometry.bakeMeshes", () => {
    it("bakes two authored meshes, keeps their triangle counts and builds a smaller ray proxy", () => {
        const sphere = new SphereGeometry(1, 96, 64);   // about 12k triangles
        const box = new BoxGeometry(1, 1, 1);
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/test-meshes.nvg", [sphere, box], { threads: 2 });
        expect(geo.meshCount).toBe(2);
        expect(geo.meshes[0]!.triangles).toBe(sphere.indexCount / 3);
        expect(geo.meshes[1]!.triangles).toBe(12);
        expect(geo.path.includes("test-meshes-")).toBe(true);
        const mesh = new VirtualMesh(geo, 0, new MeshStandardMaterial());
        const proxy = mesh.rayProxy(1000)!;
        expect(proxy).toBeTruthy();
        const tris = proxy.geometry.indexCount / 3;
        expect(tris).toBeGreaterThan(100);
        expect(tris).toBeLessThanOrEqual(1100);
        // the same meshes again are found in the cache (same file name)
        const again = VirtualGeometry.bakeMeshes(".nova/vg/test-meshes.nvg", [sphere, box], { threads: 2 });
        expect(again.path).toBe(geo.path);
        geo.dispose();
        again.dispose();
    });
});
