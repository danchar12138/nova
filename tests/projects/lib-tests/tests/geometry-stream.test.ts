import { BufferAttribute, BufferGeometry, EditableMesh, fs, GpuGeometryCache, Matrix4, Mesh, MeshSurfaceSampler,
    Physics, Raycaster, subdivideGeometry, surfaceAttribute, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

describe("project geometry streams", () => {
    it("refreshes every owner of a changed attribute, its bounds and its GPU copy", async () => {
        const positions = new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0), 3);
        const a = new BufferGeometry().setAttribute("position", positions);
        const b = new BufferGeometry().setAttribute("position", positions);
        a.computeBoundingSphere(); b.computeBoundingSphere();
        const cache = new GpuGeometryCache();
        try {
            const before = cache.getGeometry(a);
            expect(new Float32Array(await before.vertices.read())[0]).toBe(0);
            const old = b.version;
            positions.setXYZ(0, -4, 0, 0);
            positions.needsUpdate = true;
            const after = cache.getGeometry(a);
            expect(new Float32Array(await after.vertices.read())[0]).toBe(-4);
            expect(a.boundingSphere).toBe(null);
            expect(b.boundingBox).toBe(null);
            expect(b.version).toBeGreaterThan(old);
            expect(b.computeBoundingSphere().center.x).toBe(-1.5);
            expect(cache.getGeometry(a).vertices.id).toBe(after.vertices.id);
        } finally { cache.dispose(); }
    });
    it("invalidates only dependent buffers across delayed consumers, failures and manual refresh", async () => {
        const g = new BufferGeometry().setAttribute("position", new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0), 3));
        const mask = new BufferAttribute(Uint8Array.of(0, 1, 2), 1);
        const positions = g.getAttribute("position")!;
        g.setAttribute("mask", mask).setIndex([0,1,2]);
        const cache = new GpuGeometryCache(), delayed = new GpuGeometryCache();
        try {
            const first = cache.getGeometry(g), late = delayed.getGeometry(g);
            const oldMask = cache.getAttributeBuffer(g, "mask"), raw = cache.getAttributeBuffer(g, "position");
            mask.array[0] = 123; mask.needsUpdate = true;
            expect(cache.getGeometry(g) === first).toBe(true);
            expect(cache.getAttributeBuffer(g, "position") === raw).toBe(true);
            const nextMask = cache.getAttributeBuffer(g, "mask");
            expect(oldMask.disposed).toBe(true);
            expect(new Uint8Array(await nextMask.read())[0]).toBe(123);
            positions.setXYZ(0, -2, 0, 0); positions.needsUpdate = true;
            const moved = cache.getGeometry(g);
            expect(first.vertices.disposed).toBe(true);
            expect(moved.indices === first.indices && !moved.indices.disposed).toBe(true);
            expect(cache.getAttributeBuffer(g, "mask") === nextMask).toBe(true);
            expect(new Float32Array(await cache.getAttributeBuffer(g, "position").read())[0]).toBe(-2);
            g.index!.array[1] = 9; g.index!.needsUpdate = true;
            expect(() => cache.getGeometry(g)).toThrow("invalid vertex");
            expect(moved.vertices.disposed || moved.indices.disposed).toBe(false);
            g.index!.array.set([0,2,1]); g.index!.needsUpdate = true;
            const reversed = cache.getGeometry(g);
            expect(moved.indices.disposed).toBe(true);
            expect(reversed.vertices === moved.vertices && !reversed.vertices.disposed).toBe(true);
            const caughtUp = delayed.getGeometry(g);
            expect(late.vertices.disposed && late.indices.disposed).toBe(true);
            expect(new Float32Array(await caughtUp.vertices.read())[0]).toBe(-2);
            expect(new Uint32Array(await caughtUp.indices.read())[1]).toBe(2);
            positions.array[0] = 3; g.version++; mask.needsUpdate = true;
            expect(new Float32Array(await cache.getGeometry(g).vertices.read())[0]).toBe(3);
            expect(reversed.indices.disposed).toBe(true);
            g.setAttribute("mask", new BufferAttribute(Uint8Array.of(17, 18, 19), 1));
            expect(new Uint8Array(await cache.getAttributeBuffer(g, "mask").read())[0]).toBe(17);
            positions.array = new Float32Array(6); positions.needsUpdate = true;
            expect(() => cache.getGeometry(g)).toThrow("invalid vertex");
        } finally { cache.dispose(); delayed.dispose(); }
    });

    it("keeps only live attribute owners and preserves packed bytes, views and padding", async () => {
        const cache = new GpuGeometryCache();
        const g = new BufferGeometry().setAttribute("position", new BufferAttribute(new Float32Array(9), 3));
        const shared = new BufferAttribute(Uint8Array.of(99, 1, 132, 255, 98).subarray(1, 4), 1, true);
        g.setAttribute("mask", shared).setAttribute("another", shared);
        try {
            const raw = cache.getAttributeBuffer(g, "mask");
            expect(Array.from(new Uint8Array(await raw.read()))).toEqual([1, 132, 255, 0]);
            g.deleteAttribute("mask");
            const version = g.version;
            shared.needsUpdate = true;
            expect(g.version).toBeGreaterThan(version);
            g.deleteAttribute("another");
            const detached = g.version;
            shared.needsUpdate = true;
            expect(g.version).toBe(detached);
            expect(() => cache.getAttributeBuffer(g, "mask")).toThrow("mask");
            g.setIndex([0, 1, 2]);
            g.polygonTriangles = Uint32Array.of(1);
            const copy = g.clone();
            copy.index!.needsUpdate = true;
            expect(copy.polygonTriangles).toBe(undefined);
            expect(g.polygonTriangles![0]).toBe(1);
            cache.release(g);
            expect(raw.disposed).toBe(true);
        } finally { cache.dispose(); }
    });

    it("matches normalized UVs across picking, surface queries and GPU loads and rejects invalid draws", async () => {
        const g = new BufferGeometry().setAttribute("position", new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0), 3));
        g.setAttribute("uv", new BufferAttribute(Uint16Array.of(0,0, 65535,0, 0,65535), 2, true));
        const hit = new Raycaster(new Vector3(0.25, 0.5, 1)).intersectObject(new Mesh(g))[0]!;
        expect([hit.uv!.x, hit.uv!.y]).toEqual([0.25, 0.5]);
        expect(surfaceAttribute(hit, "uv")).toEqual([0.25, 0.5]);
        const cache = new GpuGeometryCache();
        try {
            const gpu = cache.getGeometry(g);
            const data = new Float32Array(await gpu.vertices.read());
            expect([data[22], data[39]]).toEqual([1, 1]);
            expect(() => cache.getGeometry(g.setIndex([0, 1, 3]))).toThrow("invalid vertex");
            expect(() => cache.getGeometry(g.setIndex([0, 1]))).toThrow("complete triangles");
            expect(gpu.vertices.disposed).toBe(false);
            g.setIndex(null).setAttribute("uv", new BufferAttribute(new Float32Array(9), 3));
            expect(() => cache.getGeometry(g)).toThrow("uv");
        } finally { cache.dispose(); }
    });

    it("samples by transformed area and shares seam-aware attribute addresses with picking", () => {
        const g = new BufferGeometry().setAttribute("position", new BufferAttribute(Float32Array.of(
            0,0,0, 1,0,0, 0,1,0,   0,0,0, 0,1,0, 0,0,1,   0,0,0, 0,0,0, 0,0,0), 3));
        g.setAttribute("uv", new BufferAttribute(Float32Array.of(0,0, 1,0, 0,1, 2,2, 3,2, 2,3, 0,0, 0,0, 0,0), 2));
        g.setAttribute("mask", new BufferAttribute(Uint8Array.of(0, 255, 255, 0, 0, 0, 0, 0, 0), 1, true));
        g.setAttribute("tag", new BufferAttribute(Uint32Array.of(1, 2, 3, 7, 7, 7, 0, 0, 0), 1));
        const sampler = new MeshSurfaceSampler(g, { transform: new Matrix4().makeScale(3, 1, 1) });
        expect(sampler.area).toBe(2);
        expect(sampler.degenerateTriangles).toBe(1);
        let count = 0;
        for (let i = 0; i < 4096; ++i) if (sampler.sample(i / 4096, 0.25, 0.5).faceIndex === 0) count++;
        expect(count).toBe(3072);
        const first = sampler.sample(0.1, 0.25, 0.5);
        expect(first.point.x).toBe(0.75);
        expect(surfaceAttribute(first, "uv")).toEqual([0.25, 0.25]);
        expect(surfaceAttribute(first, "mask")).toEqual([0.5]);
        expect(() => surfaceAttribute(first, "tag")).toThrow("nearest");
        expect(surfaceAttribute(first, "tag", "nearest")).toEqual([1]);
        const picked = new Raycaster(new Vector3(0.25, 0.25, 2)).intersectObject(new Mesh(g))[0]!;
        expect(surfaceAttribute(picked, "mask")).toEqual([0.5]);
        expect(surfaceAttribute(picked, "uv")).toEqual([picked.uv!.x, picked.uv!.y]);
        const second = new MeshSurfaceSampler(g, { weight: i => i === 1 ? 1 : 0 }).sample(0, 0.25, 0.5);
        expect(surfaceAttribute(second, "uv")).toEqual([2.25, 2.25]);
        expect(() => new MeshSurfaceSampler(g, { weight: () => 0 })).toThrow("positive");
        expect(() => sampler.sample(1, 0, 0)).toThrow("coordinates");
        g.translate(1, 0, 0);
        expect(() => sampler.sample(0, 0, 0)).toThrow("rebuild");
        expect(() => surfaceAttribute(first, "mask")).toThrow("changed");
    });

    it("keeps one perforated surface across Boolean editing, refinement, sampling, GPU data, picking and physics", async () => {
        const blank = EditableMesh.extrude([[-1,-1],[1,-1],[1,1],[-1,1]], 1);
        const tool = EditableMesh.extrude([[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]], 2);
        const cut = blank.boolean(tool, "subtract");
        const g = subdivideGeometry(cut.toGeometry(), { levels: 2 });
        const sampler = new MeshSurfaceSampler(g);
        expect(sampler.area).toBeCloseTo(18, 5);
        const cache = new GpuGeometryCache(), world = new Physics({ autoStep: false });
        try {
            const gpu = cache.getGeometry(g);
            const source = cache.getAttributeBuffer(g, "sourceMesh");
            const ids = new Uint32Array(await source.read());
            const indices = new Uint32Array(await gpu.indices.read());
            const vertices = new Float32Array(await gpu.vertices.read());
            expect(gpu.indexCount).toBe(g.indexCount);
            let walls = 0;
            for (let i = 0; i < 1024; ++i) {
                const sample = sampler.sample((i + 0.5) / 1024, 0.375, 0.625);
                const origin = surfaceAttribute(sample, "sourceMesh")[0]!;
                if (origin === 1) walls++;
                const xyz = surfaceAttribute(sample, "position");
                for (let axis = 0; axis < 3; ++axis) {
                    let value = 0;
                    for (let j = 0; j < 3; ++j) {
                        const index = indices[sample.faceIndex * 3 + j]!;
                        if (ids[index] !== origin) throw new Error("GPU source ID mismatch");
                        value += vertices[index * 16 + axis]! * sample.barycentric[j]!;
                    }
                    if (Math.abs(value - xyz[axis]!) > 1e-6) throw new Error("GPU vertex mismatch");
                }
            }
            expect(walls).toBeGreaterThan(200);
            const mesh = new Mesh(g);
            world.addBody(EditableMesh.fromGeometry(g).toStaticMesh());
            expect(new Raycaster(new Vector3(0,0,4)).intersectObject(mesh).length).toBe(0);
            expect(!world.raycast([0,0,4], [0,0,-1], 6)).toBe(true);
            const picked = new Raycaster(new Vector3(0.81,0.13,4)).intersectObject(mesh)[0]!;
            const distance = world.raycast([0.81,0.13,4], [0,0,-1], 6)!.distance;
            expect(distance).toBeCloseTo(picked.distance, 5);
            fs.writeFile(".nova/geometry-interop.json", JSON.stringify({ triangles: g.indexCount / 3, vertices: g.vertexCount,
                area: sampler.area, walls, samples: 1024, distance, gpuBytes: gpu.vertices.size + gpu.indices.size + source.size }));
        } finally { cache.dispose(); world.dispose(); }
    });
});
