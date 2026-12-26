import { BoxGeometry, Matrix4, MeshBasicMaterial, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
import { describe, expect, it } from "nova/test";

function fixture(body: (mesh: VirtualMesh, geo: VirtualGeometry) => void): void {
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/ray-lod115.nvg", [new SphereGeometry(1, 48, 32), new BoxGeometry(1, 1, 1), new SphereGeometry(1, 6, 6)], { threads: 1 });
    try { body(new VirtualMesh(geo, 0, new MeshBasicMaterial(), 2), geo); }
    finally { geo.dispose(); }
}
function rejects(fn: () => unknown): void {
    let code = "";
    try { fn(); } catch (error) { code = (error as {code: string}).code; }
    expect(code).toBe("NV-RENDER-0003");
}

describe("virtual ray updates", () => {
    it("keeps hysteresis with the object after a swap and skips unchanged proxy uploads", () => fixture((mesh) => {
        mesh.rayLodTriangles = [100, 800]; mesh.rayLodAngles = [0.1];
        const place = (slot: number, angle: number) => mesh.setMatrixAt(slot,new Matrix4().makeTranslation(0,0,-mesh.boundingSphere.radius/angle));
        place(0,0.05); place(1,0.2); mesh.setInstanceKeys([11,22]);
        const [coarse,fine] = mesh.rayProxies(0,0,0);
        expect(coarse.geometry.indexCount).toBeLessThan(fine.geometry.indexCount);
        place(0,0.1); place(1,0.1); mesh.setInstanceKeys([22,11]);
        const after = mesh.rayProxies(0,0,0);
        expect(after[0].instanceKeyAt(0)).toBe(11); expect(after[1].instanceKeyAt(0)).toBe(22);
        const revision = fine.instanceVersion;
        expect(mesh.rayProxies(0,0,0)[1].instanceVersion).toBe(revision);
        mesh.count = 0; mesh.count = 2;
        expect(mesh.rayProxies(0,0,0)[0].count).toBe(2);
    }));
    it("honors a changed single proxy target without mutating earlier results", () => fixture((mesh, geo) => {
        const coarse = mesh.rayProxy(80)!;
        expect(mesh.rayProxy(80) === coarse).toBe(true);
        const fine = mesh.rayProxy(10000)!;
        expect(fine.geometry.indexCount).toBe(geo.meshes[0]!.triangles * 3);
        expect(coarse.geometry.indexCount).toBeLessThan(fine.geometry.indexCount);
        expect(mesh.rayProxy(12000) === fine).toBe(true);
    }));
    it("uses edited triangle budgets at the same camera and preserves the full reference", () => fixture((mesh) => {
        mesh.rayLodTriangles = [80, 200]; mesh.rayLodAngles = [0.5];
        const coarse = mesh.rayProxies(0, 0, 100)[0]!;
        const full = mesh.referenceMesh()!;
        mesh.rayLodTriangles[0] = 150;
        const changed = mesh.rayProxies(0, 0, 100)[0]!;
        expect(changed.geometry.indexCount).toBeGreaterThan(coarse.geometry.indexCount);
        expect(mesh.rayProxies(0, 0, 100)[0] === changed).toBe(true);
        expect(mesh.referenceMesh() === full).toBe(true);
        mesh.rayLodTriangles = [10000];
        expect(mesh.rayProxies(0, 0, 100)[0]!.geometry.indexCount).toBe(full.geometry.indexCount);
    }));
    it("responds to in-place angle edits without camera motion and retains ordinary hysteresis", () => fixture((mesh) => {
        mesh.rayLodTriangles = [100, 800]; mesh.rayLodAngles = [0.2];
        const coarse = mesh.rayProxies(0, 0, 10)[0]!;
        mesh.rayLodAngles[0] = 0.05;
        const fine = mesh.rayProxies(0, 0, 10)[0]!;
        expect(fine.geometry.indexCount).toBeGreaterThan(coarse.geometry.indexCount);
        expect(mesh.rayProxies(0, 0, mesh.boundingSphere.radius / 0.05)[0] === fine).toBe(true);
        expect(mesh.rayProxies(0, 0, 100)[0] === coarse).toBe(true);
    }));
    it("does not let single proxy reads consume pending LOD matrix changes", () => fixture((mesh) => {
        const proxy = mesh.rayProxies(0, 0, 5)[0]!;
        proxy.clearUpdates(); const version = proxy.instanceVersion;
        mesh.setMatrixAt(0, new Matrix4().makeTranslation(3, 0, 0));
        mesh.rayProxy();
        const current = mesh.rayProxies(0, 0, 5)[0]!;
        expect(current.instanceMatrix[12]).toBe(3);
        expect(current.instanceVersion).toBeGreaterThan(version);
        expect(current.allUpdated).toBe(true);
    }));
    it("resynchronizes inactive levels and changed instance counts", () => fixture((mesh) => {
        mesh.rayLodTriangles = [100, 800]; mesh.rayLodAngles = [0.1];
        const far = mesh.rayProxies(0, 0, 100)[0]!;
        mesh.setMatrixAt(0, new Matrix4().makeTranslation(1, 0, 0));
        mesh.rayProxies(0, 0, 2);
        expect(mesh.rayProxies(0, 0, 100)[0]!.instanceMatrix[12]).toBe(1);
        mesh.count = 1;
        mesh.setMatrixAt(1, new Matrix4().makeTranslation(2, 0, 0));
        mesh.rayProxies(0, 0, 100);
        mesh.count = 2;
        const both = mesh.rayProxies(0, 0, 100)[0]!;
        expect(both === far).toBe(true);
        expect(both.instanceMatrix[28]).toBe(2);
    }));
    it("publishes matrix versions to reference, single and distance proxies independently", () => fixture((mesh) => {
        const full = mesh.referenceMesh()!, single = mesh.rayProxy()!;
        full.clearUpdates(); single.clearUpdates();
        const fv = full.instanceVersion, sv = single.instanceVersion;
        mesh.setMatrixAt(0, new Matrix4().makeTranslation(0, 2, 0));
        mesh.rayProxies(0, 0, 10);
        expect(mesh.referenceMesh()!.instanceVersion).toBeGreaterThan(fv);
        expect(mesh.rayProxy()!.instanceVersion).toBeGreaterThan(sv);
        expect(full.allUpdated && single.allUpdated).toBe(true);
    }));
    it("invalidates all source caches when the selected mesh changes", () => fixture((mesh, geo) => {
        mesh.rayProxy(); mesh.referenceMesh(); mesh.rayProxies(0, 0, 1);
        mesh.meshIndex = 1;
        for (const proxy of [mesh.referenceMesh()!, mesh.rayProxy()!, ...mesh.rayProxies(0, 0, 1)]) {
            expect(proxy.geometry.indexCount).toBe(geo.meshes[1]!.triangles * 3);
        }
    }));
    it("resets cached source data when switching containers at the same mesh index", () => fixture((mesh) => {
        const second = VirtualGeometry.bakeMeshes(".nova/vg/other115.nvg", [new BoxGeometry(2, 2, 2)], { threads: 1 });
        try {
            mesh.rayProxy(); mesh.referenceMesh(); mesh.rayProxies(0, 0, 1);
            mesh.geometry = second;
            for (const proxy of [mesh.referenceMesh()!, mesh.rayProxy()!, ...mesh.rayProxies(0, 0, 1)]) expect(proxy.geometry.indexCount).toBe(36);
            mesh.meshIndex = 1;
            rejects(() => mesh.referenceMesh());
            mesh.meshIndex = 0;
            expect(mesh.referenceMesh()!.geometry.indexCount).toBe(36);
        } finally { second.dispose(); }
    }));
    it("rejects invalid target and threshold requests and accepts a repaired configuration", () => fixture((mesh) => {
        for (const value of [0, -1, NaN, Infinity, 1.5]) rejects(() => mesh.rayProxy(value));
        for (const values of [[], [NaN], [0], [3.5], [Infinity]]) {
            mesh.rayLodTriangles = values;
            rejects(() => mesh.rayProxies(0, 0, 10));
        }
        mesh.rayLodTriangles = [80, 120, 180];
        for (const angles of [[-1, 0.2], [0.2, 0.1], [0.1], [0.1, NaN]]) {
            mesh.rayLodAngles = angles;
            rejects(() => mesh.rayProxies(0, 0, 10));
        }
        mesh.rayLodAngles = [0.02, 0.09];
        expect(mesh.rayProxies(0, 0, 10).length).toBe(1);
    }));
    it("diagnoses a simplification that produced no triangles without caching an empty proxy", () => fixture((mesh) => {
        // This closed mesh collapses completely at one triangle with the pinned simplifier.
        mesh.meshIndex = 2;
        rejects(() => mesh.rayProxy(1));
        expect(mesh.rayProxy(160)!.geometry.indexCount).toBeGreaterThan(0);
        mesh.rayLodTriangles = [1];
        rejects(() => mesh.rayProxies(0, 0, 10));
        mesh.rayLodTriangles[0] = 160;
        expect(mesh.rayProxies(0, 0, 10)[0]!.geometry.indexCount).toBeGreaterThan(0);
    }));
});
