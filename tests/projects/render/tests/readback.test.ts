import { BufferUsage, copyBuffer, createBuffer, nativeService } from "nova";
import { expect, it, waitFrames } from "nova/test";

const resources = () => nativeService("gpu.resources", {}) as Record<string, number>;
const usage = BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc;

it("exact graphics > concurrent readbacks preserve command order and independent snapshots across reuse and disposal", async () => {
    const limit = resources().readbackCacheLimitBuffers;
    expect(limit).toBeGreaterThan(1);
    const buffer = createBuffer({ size: 16, usage });
    function batch(count: number, base: number) {
        return Promise.all(Array.from({ length: count }, (_, i) => {
            const n = base + i;
            buffer.write(new Uint32Array([n, n + 1, n + 2, n + 3]));
            return buffer.read(4 * (i % 3), 8);
        }));
    }
    const first = await batch(limit + 3, 0);
    const before = resources();
    expect(before.idleReadbackBuffers).toBe(limit);
    expect(before.idleReadbackBytes).toBe(limit * 8);
    const pending = batch(limit, 1000);
    buffer.dispose();
    const second = await pending;
    const after = resources();
    expect(after.readbackReuses - before.readbackReuses).toBe(limit);
    expect(after.readbackAllocations).toBe(before.readbackAllocations);
    for (const [base, snapshots] of [[0, first], [1000, second]] as const) {
        snapshots.forEach((snapshot, i) => {
            const n = base + i + i % 3;
            expect(Array.from(new Uint32Array(snapshot))).toEqual([n, n + 1]);
        });
    }
});

it("exact graphics > staging cache bounds retained bytes and expires without more readbacks", async () => {
    const { readbackCacheLimitBytes: cap, readbackIdleFrames: lifetime } = resources();
    expect(lifetime).toBeGreaterThan(0);
    const size = cap / 4;
    const buffer = createBuffer({ size, usage });
    try {
        buffer.write(new Uint32Array([0x76543210]), size - 4);
        for (let i = 0; i < 2; ++i) {
            const snapshots = await Promise.all(Array.from({ length: 5 }, () => buffer.read()));
            for (const snapshot of snapshots) expect(new Uint32Array(snapshot, size - 4)[0]).toBe(0x76543210);
            const stats = resources();
            expect(stats.idleReadbackBytes).toBe(Math.floor(cap / size) * size);
            expect(stats.idleReadbackBuffers).toBe(Math.floor(cap / size));
        }
    } finally { buffer.dispose(); }
    await waitFrames(lifetime + 4);
    expect(resources().idleReadbackBuffers).toBe(0);
    expect(resources().idleReadbackBytes).toBe(0);
});

it("exact graphics > invalid buffer ranges fail before recording and leave later reads intact", async () => {
    const a = createBuffer({ size: 16, usage }), b = createBuffer({ size: 12, usage });
    try {
        const invalid: [() => unknown, string][] = [
            [() => a.read(12, 8), "readBuffer: offset 12 and size 8 exceed buffer capacity 16 bytes"],
            [() => a.read(0, 0), "readBuffer: size must be greater than 0"],
            [() => a.write(new Uint32Array([1]), 16), "writeBuffer: offset 16 and size 4 exceed buffer capacity 16 bytes"],
            [() => copyBuffer(a, b, 4, Number.MAX_SAFE_INTEGER), "copyBuffer src: offset 9007199254740991"],
            [() => copyBuffer(a, b, 4, 0, 12), "copyBuffer dst: offset 12 and size 4 exceed buffer capacity 12 bytes"],
        ];
        for (const [run, message] of invalid) {
            let error: { code?: string; message?: string } = {};
            try { run(); } catch (e) { error = e as Error; }
            expect(error.code).toBe("NV-GPU-0007");
            expect(error.message?.includes(message)).toBe(true);
        }
        a.write(new Uint8Array(0), a.size);
        copyBuffer(a, b, 0, a.size, b.size);
        a.write(new Uint32Array([123]), 12);
        copyBuffer(a, b, 4, 12, 8);
        expect(new Uint32Array(await b.read(8))[0]).toBe(123);
    } finally { a.dispose(); b.dispose(); }
});
