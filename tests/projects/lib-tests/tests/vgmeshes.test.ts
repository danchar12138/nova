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
        const pos = geometry.getAttribute("position")!, alpha = new Uint8Array(pos.count * 4).fill(255);
        for (let i=0; i<pos.count; i++) if (Math.hypot(pos.getX(i),pos.getY(i)) < .51) alpha[4*i+3] = 0;
        geometry.setAttribute("color",new BufferAttribute(alpha,4,true));
        geometry.setAttribute("uv1",geometry.getAttribute("uv")!.clone());
        geometry.computeTangents();
        function boundary(g: BufferGeometry) {
            const a = g.getAttribute("color")!, p = g.getAttribute("position")!, idx = g.index!.array;
            const result: string[] = [];
            for (let i=0; i<idx.length; i+=3) {
                const ids = [idx[i]!,idx[i+1]!,idx[i+2]!];
                if (ids.every(k=>a.array[4*k+3]===a.array[4*ids[0]!+3])) continue;
                result.push(ids.map(k=>`${p.getX(k)},${p.getY(k)},${a.array[4*k+3]}`).sort().join("|"));
            }
            return result.sort();
        }
        const expected = boundary(geometry);
        expect(expected.length).toBeGreaterThan(0);
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/test-alpha-cutout.nvg",[geometry],{threads:1});
        try {
            const mesh = new VirtualMesh(geo,0,new MeshStandardMaterial({vertexAlpha:true,alphaTest:.5}));
            mesh.rayLodTriangles = [8,32];
            for (const {geometry:g} of [mesh.rayProxy(32)!,...mesh.rayProxies(0,0,400)]) {
                expect(g.indexCount).toBeLessThan(geometry.indexCount);
                expect(g.getAttribute("color")!.normalized).toBe(true);
                expect(boundary(g)).toEqual(expected);
            }
            mesh.rayLodTriangles[0]=0;
            expect(()=>mesh.rayProxies(0,0,400)).toThrow("positive");
        } finally { geo.dispose(); }
    });

    it("reduces continuous alpha away from the active cut while keeping the original interpolation", () => {
        const grid = new PlaneGeometry(2, 2, 64, 64), pos = grid.getAttribute("position")!;
        const rgba = new Float32Array(pos.count * 4).fill(1);
        for (let i = 0; i < pos.count; i++) rgba[i * 4 + 3] = (1 + pos.getX(i)) / 2;
        grid.setAttribute("color", new BufferAttribute(rgba, 4));
        const geo = VirtualGeometry.bakeMeshes(".nova/vg/gradient.nvg", [grid], { threads: 1 });
        try {
            const mat = new MeshStandardMaterial({vertexAlpha: true, alphaTest: .33});
            const mesh = new VirtualMesh(geo, 0, mat);
            mesh.rayLodTriangles = [1024];
            const full = mesh.referenceMesh();
            let previous: BufferGeometry | undefined;
            for (const [cut, opacity] of [[.33, 1], [.33, .5], [.18, .5], [.33, 1]] as const) {
                mat.alphaTest = cut;
                mat.opacity = opacity;
                const current = mesh.rayProxy(1024)!.geometry;
                expect(current === previous).toBe(false);
                previous = current;
                expect(mesh.rayProxy(1024)!.geometry === current).toBe(true);
                expect(mesh.referenceMesh() === full).toBe(true);
                for (const g of [current, mesh.rayProxies(0, 0, 400)[0]!.geometry]) {
                    expect(g.indexCount / 3).toBeLessThan(1500);
                    const a = g.getAttribute("color")!, p = g.getAttribute("position")!;
                    const idx = g.index!.array;
                    let crossings = 0;
                    for (let i = 0; i < idx.length; i += 3) {
                        const values = [idx[i]!, idx[i+1]!, idx[i+2]!].map(k => a.array[4*k+3]!);
                        if (Math.min(...values)*opacity < cut && Math.max(...values)*opacity >= cut) {
                            crossings++;
                            expect(Math.max(...values) - Math.min(...values)).toBe(1/64);
                        }
                    }
                    expect(crossings).toBe(128);
                    for (let i = 0; i < p.count; ++i) expect(a.array[4*i+3]).toBe((1+p.getX(i))/2);
                }
            }
            mat.alphaTest = 0;
            mat.transparent = true;
            expect(mesh.rayProxy(1024)!.geometry.indexCount).toBe(grid.indexCount);
            mat.vertexAlpha = false;
            expect(mesh.rayProxy(1024)!.geometry.indexCount / 3).toBeLessThan(1500);
        } finally { geo.dispose(); }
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
