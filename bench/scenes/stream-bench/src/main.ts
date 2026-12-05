// Streaming throughput (PLAN section 11.2, DirectStorage: >= 2 GB/s effective on NVMe).
//   nova run bench/scenes/stream-bench headless=1 frames=3      (prints one STREAM_BENCH line)
//
// 24 procedural meshes of one million triangles are baked into a GDeflate compressed virtualized geometry container (about 450 MB; cached under .nova/).
// Then 12,000 pages (1.5 GB of decompressed page data, the container read about three times over) are loaded into a pool buffer with DirectStorage and,
// for comparison, with the CPU path (4 threads reading and decompressing). The effective throughput counts decompressed bytes.
import { BufferUsage, VirtualGeometry, createBuffer, onFrame, type ProceduralMeshSource } from "nova";

const sources: ProceduralMeshSource[] = [];
for (let i = 0; i < 24; i++) sources.push({ kind: i % 3 === 0 ? "terrain" : i % 3 === 1 ? "rock" : "knot", seed: 500 + i, triangles: 1_000_000 });
const geometry = VirtualGeometry.bake(".nova/vg/stream.nvg", sources, { threads: 8 });
const slots = 4096;
const pool = createBuffer({ size: slots * geometry.pageBytes, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.Streaming, name: "stream bench pool" });
let frame = 0;
onFrame(() => {
    if (frame++ !== 1) return;
    const out: Record<string, unknown> = { pages: geometry.pageCount, fileMB: Math.round(geometry.fileBytes / 1e6) };
    for (const backend of ["directstorage", "cpu"] as const) {
        try {
            const warm = geometry.benchmarkLoad(pool, 512, slots, backend);   // opens the file, creates the queue
            const r = geometry.benchmarkLoad(pool, 12000, slots, backend);
            out[backend] = { gbPerSecond: +r.gbPerSecond!.toFixed(2), seconds: +r.seconds!.toFixed(2), rawMB: Math.round(r.rawBytes! / 1e6), storedMB: Math.round(r.storedBytes! / 1e6), warmGBs: +warm.gbPerSecond!.toFixed(2) };
        } catch (e) {
            out[backend] = { error: String(e) };
        }
    }
    console.log("STREAM_BENCH " + JSON.stringify(out));
});
