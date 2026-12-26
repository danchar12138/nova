import { BoxGeometry, BufferAttribute, BufferGeometry, MeshStandardMaterial, SphereGeometry, VirtualGeometry, VirtualMesh } from "nova";
import { describe, expect, it } from "nova/test";

function source(): BufferGeometry {
    const geometry = new SphereGeometry(1, 48, 32);
    const count = geometry.vertexCount;
    const ids = new Float32Array(count), uv1 = new Float32Array(count * 2), colors = new Float32Array(count * 4), bytes = new Uint8Array(count * 2);
    for (let i = 0; i < count; i++) {
        ids[i] = i;
        uv1.set([i / count, 1 - i / count], i * 2);
        colors.set([i / count, 0.3, 0.7, 0.5], i * 4);
        bytes.set([i % 251, (i * 3) % 251], i * 2);
    }
    geometry.setAttribute("vertexId", new BufferAttribute(ids, 1));
    geometry.setAttribute("uv1", new BufferAttribute(uv1, 2));
    geometry.setAttribute("color", new BufferAttribute(colors, 4));
    geometry.setAttribute("projectData", new BufferAttribute(bytes, 2, true));
    geometry.computeTangents();
    return geometry;
}
function sameVertices(actual: BufferGeometry, expected: BufferGeometry): void {
    const ids = actual.getAttribute("vertexId");
    expect(!!ids).toBe(true);
    expect(Object.keys(actual.attributes).sort()).toEqual(Object.keys(expected.attributes).sort());
    for (const [name, original] of Object.entries(expected.attributes)) {
        const attribute = actual.getAttribute(name)!;
        expect(attribute.itemSize).toBe(original.itemSize);
        expect(attribute.normalized).toBe(original.normalized);
        expect(attribute.array.constructor === original.array.constructor).toBe(true);
        expect(attribute.count).toBe(actual.vertexCount);
        const values: number[] = [], wanted: number[] = [];
        for (let i = 0; i < actual.vertexCount; i++) {
            const old = ids!.array[i]!;
            for (let k = 0; k < attribute.itemSize; k++) {
                values.push(attribute.array[i * attribute.itemSize + k]!);
                wanted.push(original.array[old * original.itemSize + k]!);
            }
        }
        expect(values).toEqual(wanted);
    }
    for (const index of actual.index!.array) expect(index < actual.vertexCount).toBe(true);
}

describe("virtual ray attributes", () => {
    it("retains full source attributes and snapshots caller edits", () => {
        const geometry = source(), expected = geometry.clone();
        const container = VirtualGeometry.bakeMeshes(".nova/vg/attributes113.nvg", [geometry], { threads: 1 });
        try {
            for (const attribute of Object.values(geometry.attributes)) attribute.array.fill(0);
            const mesh = new VirtualMesh(container, 0, new MeshStandardMaterial());
            const full = mesh.referenceMesh()!.geometry;
            sameVertices(full, expected);
            expect(Array.from(full.index!.array)).toEqual(Array.from(expected.index!.array));
            const unsimplified = mesh.rayProxy(10000)!.geometry;
            sameVertices(unsimplified, expected);
        } finally { container.dispose(); }
    });
    it("remaps every attribute on simplified and distance-selected ray proxies", () => {
        const geometry = source();
        const container = VirtualGeometry.bakeMeshes(".nova/vg/attributes113.nvg", [geometry], { threads: 1 });
        try {
            const mesh = new VirtualMesh(container, 0, new MeshStandardMaterial());
            const coarse = mesh.rayProxy(120)!.geometry;
            expect(coarse.indexCount).toBeLessThan(geometry.indexCount);
            sameVertices(coarse, geometry);
            mesh.rayLodTriangles = [80, 160, 320];
            for (const proxy of mesh.rayProxies(0, 0, 100)) sameVertices(proxy.geometry, geometry);
        } finally { container.dispose(); }
    });
    it("keeps one mesh's authored normals when another mesh has no normals", () => {
        const first = new BoxGeometry(1, 1, 1), second = new BoxGeometry(1, 1, 1);
        const normals = new Float32Array(first.vertexCount * 3);
        for (let i = 0; i < first.vertexCount; i++) normals[i * 3] = 1;
        first.setAttribute("normal", new BufferAttribute(normals, 3)); second.deleteAttribute("normal");
        const container = VirtualGeometry.bakeMeshes(".nova/vg/mixed113.nvg", [first, second], { threads: 1 });
        try {
            const material = new MeshStandardMaterial();
            expect(Array.from(new VirtualMesh(container, 0, material).referenceMesh()!.geometry.getAttribute("normal")!.array)).toEqual(Array.from(normals));
            const generated = new VirtualMesh(container, 1, material).referenceMesh()!.geometry.getAttribute("normal")!;
            expect(generated.count).toBe(second.vertexCount);
            expect(Array.from(generated.array).every(Number.isFinite)).toBe(true);
        } finally { container.dispose(); }
    });
    it("rejects malformed vertex attributes before baking and permits repair", () => {
        const geometry = new BoxGeometry(1, 1, 1);
        geometry.setAttribute("uv1", new BufferAttribute(new Float32Array(2), 2));
        expect(() => VirtualGeometry.bakeMeshes(".nova/vg/repair113.nvg", [geometry])).toThrow("attribute uv1");
        geometry.deleteAttribute("uv1");
        geometry.setAttribute("normal", new BufferAttribute(new Float32Array(geometry.vertexCount * 2), 2));
        expect(() => VirtualGeometry.bakeMeshes(".nova/vg/repair113.nvg", [geometry])).toThrow("normal needs three components");
        geometry.computeVertexNormals();
        const container = VirtualGeometry.bakeMeshes(".nova/vg/repair113.nvg", [geometry], { threads: 1 });
        expect(container.meshCount).toBe(1); container.dispose();
    });
});