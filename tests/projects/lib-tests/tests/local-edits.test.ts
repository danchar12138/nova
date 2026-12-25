import { BufferAttribute, BufferGeometry, GpuGeometryCache, Mesh, MeshSurfaceSampler, Raycaster, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("local edits > disjoint updates survive shared owners, lagging caches and full refresh", async () => {
    const p = new BufferAttribute(new Float32Array(36), 3);
    const uv = new BufferAttribute(new Uint16Array(24), 2, true);
    const a = new BufferGeometry().setAttribute("position", p).setAttribute("uv", uv);
    const b = new BufferGeometry().setAttribute("position", p);
    const cache = new GpuGeometryCache(), late = new GpuGeometryCache(), fresh = new GpuGeometryCache();
    try {
        const first = cache.getGeometry(a), other = cache.getGeometry(b), old = late.getGeometry(a);
        const raw = cache.getAttributeBuffer(a, "position");
        const before = cache.uploadedBytes, delayed = late.uploadedBytes;
        p.setXYZ(2, 1, 2, 3).markUpdated(2);
        uv.array.set([32768, 65535, 123, 0], 4); uv.markUpdated(2, 2);
        const changed = cache.getGeometry(a);
        expect(changed.vertices === first.vertices && changed.indices === first.indices).toBe(true);
        expect(cache.uploadedBytes - before).toBe(128);
        p.setXYZ(11, -1, 0, 1).markUpdated(11);
        const last = cache.getGeometry(a), lagged = late.getGeometry(a);
        expect(lagged.vertices === old.vertices).toBe(true);
        expect(late.uploadedBytes - delayed).toBe(192);
        expect(cache.getGeometry(b).vertices === other.vertices).toBe(true);
        expect(cache.getAttributeBuffer(a, "position") === raw).toBe(true);
        expect(cache.uploadedBytes - before).toBe(128 + 64 + 128 + 24);
        const reference = Array.from(new Uint8Array(await fresh.getGeometry(a).vertices.read()));
        for (const v of [lagged.vertices, last.vertices]) expect(Array.from(new Uint8Array(await v.read()))).toEqual(reference);
        expect(Array.from(new Float32Array(await raw.read()))).toEqual(Array.from(p.array));
        expect(new Float32Array(await other.vertices.read(11 * 64, 4))[0]).toBe(-1);
        for (let i = 0; i < 33; i++) {
            p.setXYZ(i % 12, i, 0, 0).markUpdated(i % 12);
            cache.getGeometry(a);
        }
        expect(last.vertices.disposed).toBe(false);
        const fallback = late.getGeometry(a);
        expect(lagged.vertices.disposed).toBe(true);
        expect(Array.from(new Uint8Array(await fallback.vertices.read()))).toEqual(Array.from(new Uint8Array(await last.vertices.read())));
        p.array[0] = 100; p.needsUpdate = true;
        p.setXYZ(9, 200, 0, 0).markUpdated(9);
        expect(new Float32Array(await late.getGeometry(a).vertices.read())[0]).toBe(100);
        expect(fallback.vertices.disposed).toBe(true);
    } finally { cache.dispose(); late.dispose(); fresh.dispose(); }
});

it("local edits > raw unaligned views preserve neighbors and zero padding", async () => {
    const cache = new GpuGeometryCache();
    const bytes = Uint8Array.of(255, 1,2,3,4,5,6,7,8,9, 255);
    const rgb = new BufferAttribute(bytes.subarray(1,10), 3, true);
    const g = new BufferGeometry().setAttribute("position", new BufferAttribute(new Float32Array(9),3)).setAttribute("color", rgb);
    try {
        const raw = cache.getAttributeBuffer(g, "color");
        const before = cache.uploadedBytes;
        rgb.array[3] = 42; rgb.markUpdated(1);
        expect(cache.getAttributeBuffer(g, "color") === raw).toBe(true);
        expect(cache.uploadedBytes - before).toBe(8);
        expect(Array.from(new Uint8Array(await raw.read()))).toEqual([1,2,3,42,5,6,7,8,9,0,0,0]);
        rgb.array[8] = 77; rgb.markUpdated(2);
        expect(cache.getAttributeBuffer(g, "color") === raw).toBe(true);
        expect(Array.from(new Uint8Array(await raw.read()))).toEqual([1,2,3,42,5,6,7,8,77,0,0,0]);
        expect(cache.uploadedBytes - before).toBe(16);
    } finally { cache.dispose(); }
});

it("local edits > validate all changed indices before writes, refresh picking and reject stale samples", async () => {
    const cache = new GpuGeometryCache();
    const p = new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0, 0,2,0), 3);
    const g = new BufferGeometry().setAttribute("position",p).setIndex([0,1,2]);
    const mesh = new Mesh(g), ray = new Raycaster(new Vector3(-0.5,0.25,2));
    const sampler = new MeshSurfaceSampler(g);
    g.computeBoundingSphere(); g.polygonTriangles = Uint32Array.of(1);
    try {
        const gpu = cache.getGeometry(g), initial = cache.uploadedBytes, version = g.version;
        for (const [start,count] of [[0,0],[-1,1],[2,3],[0.5,1],[0,NaN]] as const)
            expect(() => p.markUpdated(start,count)).toThrow("item range");
        expect(g.version).toBe(version);
        expect(ray.intersectObject(mesh).length).toBe(0);
        p.setXYZ(0,-2,0,0).markUpdated(0);
        g.index!.array[2] = 9; g.index!.markUpdated(2);
        expect(g.boundingSphere).toBe(null);
        expect(g.polygonTriangles).toBe(undefined);
        expect(() => cache.getGeometry(g)).toThrow("invalid vertex");
        expect(cache.uploadedBytes).toBe(initial);
        expect(new Float32Array(await gpu.vertices.read())[0]).toBe(0);
        g.index!.array[2] = 3; g.index!.markUpdated(2);
        const fixed = cache.getGeometry(g);
        expect(fixed.vertices === gpu.vertices && fixed.indices === gpu.indices).toBe(true);
        expect(cache.uploadedBytes - initial).toBe(68);
        expect(new Uint32Array(await fixed.indices.read())[2]).toBe(3);
        expect(new Float32Array(await fixed.vertices.read())[0]).toBe(-2);
        expect(ray.intersectObject(mesh).length).toBe(1);
        expect(() => sampler.sample(0,0.2,0.3)).toThrow("rebuild");
    } finally { cache.dispose(); }
});

it("local edits > exact bounds match a fresh scan after extremes move, shrink and cross blocks", () => {
    const count = 8195;
    const p = new BufferAttribute(Float32Array.from({ length: count * 3 }, (_, i) => Math.sin(i * 2.7) * 13), 3);
    const g = new BufferGeometry().setAttribute("position", p);
    function compare() {
        const copy = new BufferGeometry().setAttribute("position", p.clone());
        const a = g.computeBoundingSphere(), b = copy.computeBoundingSphere();
        expect(a.radius).toBe(b.radius);
        expect(a.center.toArray()).toEqual(b.center.toArray());
        expect(g.boundingBox!.min.toArray()).toEqual(copy.boundingBox!.min.toArray());
        expect(g.boundingBox!.max.toArray()).toEqual(copy.boundingBox!.max.toArray());
    }
    compare();
    for (const i of [0, 511, 512, 7123, count-1]) {
        p.setXYZ(i, 100, -500, 10).markUpdated(i); compare();
        p.setXYZ(i, 0, 0, 0).markUpdated(i); compare();
    }
    p.setXYZ(511, 100, 0, 0).setXYZ(512, 0, -200, 0).markUpdated(511, 2); compare();
    for (let i = 0; i < 45; i++) p.setXYZ(i*177, i+500, -i, 2).markUpdated(i*177);
    compare();
    g.translate(-400,40,300); p.setXYZ(7,50,70,10).markUpdated(7); compare();
});

it("local edits > custom draws share a previous pose until commit and reset on topology change", async () => {
    const p = new BufferAttribute(Float32Array.of(0,0,0, 1,0,0, 0,1,0), 3);
    const g = new BufferGeometry().setAttribute("position", p).setIndex([0,1,2]);
    const cache = new GpuGeometryCache();
    try {
        expect(cache.getGeometry(g, true).prevVertices).toBe(undefined);
        p.setXYZ(0,1,2,3).markUpdated(0);
        const a = cache.getGeometry(g, true);
        p.setXYZ(0,4,5,6).setXYZ(1,7,8,9).markUpdated(0,2);
        const b = cache.getGeometry(g, true);
        expect(a.prevVertices === b.prevVertices).toBe(true);
        async function positions() { return Array.from(new Float32Array(await b.prevVertices!.read())); }
        expect(await positions()).toEqual([0,0,0,0, 1,0,0,0, 0,1,0,0]);
        expect(cache.historyVertices).toBe(3);
        cache.commitMotion(); cache.commitMotion();
        expect(cache.historyVertices).toBe(5);
        expect(await positions()).toEqual([4,5,6,0, 7,8,9,0, 0,1,0,0]);
        p.setXYZ(2, 10,11,12).markUpdated(2); cache.getGeometry(g, true);
        g.index!.array.set([1,0,2]); g.index!.markUpdated(0,2);
        expect(cache.getGeometry(g, true).prevVertices).toBe(undefined);
        expect(b.prevVertices!.disposed).toBe(true);
        cache.commitMotion();
        expect(cache.historyVertices).toBe(5);
        p.setXYZ(1, 10,0,0); p.needsUpdate = true;
        const c = cache.getGeometry(g, true);
        expect(new Float32Array(await c.prevVertices!.read())[4]).toBe(7);
        const prior = c.prevVertices!;
        cache.resetMotion(); cache.commitMotion();
        expect(prior.disposed).toBe(true);
        expect(cache.getGeometry(g).prevVertices).toBe(undefined);
        expect(c.vertices.disposed).toBe(false);
        p.setXYZ(1, 11,0,0).markUpdated(1);
        const next = cache.getGeometry(g, true).prevVertices!;
        cache.release(g); cache.commitMotion();
        expect(next.disposed).toBe(true);
    } finally { cache.dispose(); }
});
