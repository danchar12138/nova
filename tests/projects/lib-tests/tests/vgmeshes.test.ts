// VirtualGeometry.bakeMeshes: authored geometry becomes a cluster container; the content hash names the file; the ray proxy is a simplified copy.
import { BoxGeometry, BufferAttribute, BufferGeometry, Matrix4, MeshStandardMaterial, PlaneGeometry, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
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

    it("keeps the authored ray silhouette for vertex-alpha cutouts", () => {
        const geometry = new PlaneGeometry(2, 2, 32, 32);
        const alpha = new Float32Array(geometry.getAttribute("position")!.count * 4).fill(1);
        geometry.setAttribute("color", new BufferAttribute(alpha, 4));
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/test-alpha-cutout.nvg", [geometry], { threads: 1 });
        const material = new MeshStandardMaterial({ vertexColors: true, vertexAlpha: true, alphaTest: .5 });
        const mesh = new VirtualMesh(geo, 0, material);
        mesh.rayLodTriangles = [8, 32];
        const proxies = mesh.rayProxies(0, 0, 400);
        expect(proxies.length).toBe(1);
        expect(proxies[0]!.geometry.indexCount / 3).toBe(geometry.indexCount / 3);
        geo.dispose();
    });

    it("ray proxies take a finer level for the near instance than for the far one, and the reference gets the full mesh ", () => {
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
