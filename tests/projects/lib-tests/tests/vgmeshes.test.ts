// VirtualGeometry.bakeMeshes: authored geometry becomes a cluster container; the content hash names the file; the ray proxy is a simplified copy.
import { BoxGeometry, Matrix4, MeshStandardMaterial, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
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

    it("ray proxies take a finer level for the near instance than for the far one, and the reference gets the full mesh (ADR 0031)", () => {
        const sphere = new SphereGeometry(1, 96, 64);
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/test-meshes.nvg", [sphere], { threads: 2 });
        const mesh = new VirtualMesh(geo, 0, new MeshStandardMaterial(), 2);
        mesh.setMatrixAt(1, new Matrix4().makeTranslation(0, 0, -400));
        mesh.rayLodTriangles = [300, 2000, 6000];
        const proxies = mesh.rayProxies(0, 0, 4);
        expect(proxies.length).toBe(2);
        const tris = proxies.map((p) => p.geometry.indexCount / 3).sort((a, b) => a - b);
        expect(tris[0]!).toBeLessThan(1000);
        expect(tris[1]!).toBeGreaterThan(3000);
        expect(proxies.every((p) => p.rayOnly && p.rayProxy && p.count === 1)).toBe(true);
        mesh.rayLodTriangles = [300, 2000, 6000];
        expect(mesh.referenceMesh()!.geometry.indexCount / 3).toBe(sphere.indexCount / 3);
        geo.dispose();
    });
});
