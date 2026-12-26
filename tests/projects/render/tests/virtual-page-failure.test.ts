import { BufferUsage, Color, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh, createBuffer } from "nova";
import { readFile, writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { native } from "nova-native";
import { linearSceneRgb } from "./linear-scene-rgb";

function fixture() {
    return VirtualGeometry.bakeMeshes(".nova/vg/read118.nvg", [new PlaneGeometry(4, 4), new PlaneGeometry(2, 2)], { threads: 1, compress: false });
}

it("virtual page failures > rejects a missing page without overwriting its slot and allows a retry", async () => {
    const geo = fixture(), saved = readFile(geo.path);
    const pool = createBuffer({ size: geo.pageBytes, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc });
    try {
        geo.setBackend("cpu", pool);
        pool.write(new Uint32Array([123456]));
        writeFile(geo.path, new Uint8Array(0));
        geo.loadPages(pool, [0], [0]);
        let failure = "", reported = 0;
        try { while (geo.pending) reported += native.vgPoll(geo.id, 1).length; } catch (e) { failure = `${(e as { code: string }).code}: ${String(e)}`; }
        const marker = new Uint32Array(await pool.read(0, 4))[0];
        writeFile(".nova/read118.json", JSON.stringify({ failure, reported, marker, pending: geo.pending }));
        expect(failure.includes("NV-IO-0001") && failure.includes("page 0")).toBe(true);
        expect(reported).toBe(0);
        expect(marker).toBe(123456);
        expect(geo.pending).toBe(0);
        writeFile(geo.path, saved);
        geo.loadPages(pool, [0], [0]);
        while (geo.pending) reported += native.vgPoll(geo.id, 1).length;
        expect(reported).toBe(1);
        const offset = new DataView(geo.table("pages")).getUint32(0, true);
        expect(Array.from(new Uint8Array(await pool.read(0, 32)))).toEqual(Array.from(new Uint8Array(saved, offset, 32)));
    } finally { writeFile(geo.path, saved); pool.dispose(); geo.dispose(); }
});

it("virtual page failures > keeps the healthy mesh resident and restores the damaged one in the same renderer", async () => {
    const geo = fixture(), saved = readFile(geo.path);
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    try {
        renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false; renderer.ao.enabled = false; renderer.gi.enabled = false;
        const { settings, stats } = renderer.virtualGeometry;
        settings.backend = "cpu"; settings.blocking = true; settings.poolMB = 1;
        const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
        scene.background = new Color(0, 0, 0); camera.position.z = 2;
        const a = new VirtualMesh(geo, 0, new MeshBasicMaterial({ color: 0xff0000 }));
        const b = new VirtualMesh(geo, 1, new MeshBasicMaterial({ color: 0x00ff00 }));
        a.position.z = -1; scene.add(a, b);
        expect(geo.pageCount).toBe(2);
        const offset = new DataView(geo.table("pages")).getUint32(24, true);
        writeFile(geo.path, saved.slice(0, offset));
        let failure = "";
        try { renderer.render(scene, camera); } catch (e) { failure = `${(e as { code: string }).code}: ${String(e)}`; }
        writeFile(".nova/resident118.json", JSON.stringify({ failure, stats, pending: geo.pending }));
        expect(failure.includes("NV-IO-0001") && failure.includes("page 1")).toBe(true);
        expect([geo.pending, stats.pendingLoads, stats.pagesLoaded, stats.residentPages, stats.pagesFailed]).toEqual([0, 0, 1, 1, 1]);
        writeFile(geo.path, saved);
        renderer.render(scene, camera);
        expect([geo.pending, stats.pendingLoads, stats.pagesLoaded, stats.residentPages]).toEqual([0, 0, 2, 2]);
        const rgb = await linearSceneRgb(renderer);
        expect(rgb.length).toBe(768);
        expect(Math.max(...rgb.map((x, i) => Math.abs(x - (i % 3 === 1 ? 1 : 0))))).toBeLessThan(0.0005);
        scene.remove(b);
        renderer.render(scene, camera);
        const red = await linearSceneRgb(renderer);
        expect(red.length).toBe(768);
        expect(Math.max(...red.map((x, i) => Math.abs(x - (i % 3 === 0 ? 1 : 0))))).toBeLessThan(0.0005);
    } finally { writeFile(geo.path, saved); renderer.dispose(); geo.dispose(); }
});

it("virtual page failures > validates batches atomically, reports mixed completions once and protects the active backend", () => {
    const geo = fixture(), saved = readFile(geo.path);
    const pool = createBuffer({ size: geo.pageBytes * 2, usage: BufferUsage.Storage | BufferUsage.CopyDst });
    try {
        geo.setBackend("cpu", pool);
        const reject = (run: () => void): string => {
            try { run(); } catch (e) { return (e as { code: string }).code; }
            return "accepted";
        };
        expect(reject(() => geo.loadPages(pool, [0, 2], [0, 1]))).toBe("NV-ASSET-0003");
        expect(reject(() => geo.loadPages(pool, [0, 1], [0, 2]))).toBe("NV-ASSET-0001");
        expect(geo.pending).toBe(0);
        const offset = new DataView(geo.table("pages")).getUint32(24, true);
        writeFile(geo.path, saved.slice(0, offset));
        geo.loadPages(pool, [0, 1], [1, 0]);
        expect(reject(() => geo.setBackend("auto", pool))).toBe("NV-ASSET-0001");
        expect(native.vgPollResults(geo.id, 0)).toEqual([]);
        expect(geo.pending).toBe(2);
        const rows = [];
        while (geo.pending) {
            const batch = native.vgPollResults(geo.id, 1);
            if (batch.length > 1) throw new Error("poll exceeded budget");
            rows.push(...batch);
        }
        rows.sort((a, b) => a.page! - b.page!);
        writeFile(".nova/poll118.json", JSON.stringify(rows));
        expect(rows.map(row => [row.page, row.slot, row.errorCode])).toEqual([[0, 1, ""], [1, 0, "NV-IO-0001"]]);
        expect(native.vgPollResults(geo.id, 2)).toEqual([]);
        geo.loadPages(pool, [0, 1], [1, 0]);
        let reported = 0, errors = 0;
        while (geo.pending) {
            try { reported += native.vgPoll(geo.id, 2).length; } catch (e) { if ((e as { code: string }).code === "NV-IO-0001") errors++; else throw e; }
        }
        expect([reported, errors]).toEqual([1, 1]);
    } finally { writeFile(geo.path, saved); pool.dispose(); geo.dispose(); }
});

it("virtual page failures > honors the poll budget across submitted batches and delivers the exact file bytes", async () => {
    const geo = fixture(), saved = readFile(geo.path);
    const pool = createBuffer({ size: geo.pageBytes * 2, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc | BufferUsage.Streaming });
    try {
        const backend = geo.setBackend("auto", pool);
        console.log(`VG_PAGE_BACKEND=${backend}`);
        geo.loadPages(pool, [1], [0]);
        geo.loadPages(pool, [0], [1]);
        const received = [];
        while (geo.pending) {
            const batch = native.vgPollResults(geo.id, 1);
            if (batch.length > 1) throw new Error("poll exceeded budget");
            received.push(...batch);
        }
        expect(received.map(row => `${row.page}:${row.slot}:${row.errorCode}`).sort()).toEqual(["0:1:", "1:0:"]);
        const table = new DataView(geo.table("pages"));
        for (let page = 0; page < 2; page++) {
            const offset = table.getUint32(24 * page, true), length = table.getUint32(24 * page + 8, true);
            const data = new Uint8Array(await pool.read((1 - page) * geo.pageBytes, length));
            const expected = new Uint8Array(saved, offset, length);
            expect(data.length === length && data.every((byte, i) => byte === expected[i])).toBe(true);
        }
        expect(geo.setBackend("cpu", pool)).toBe("cpu");
    } finally { geo.dispose(); pool.dispose(); }
});

it("virtual page failures > drains deferred completions before releasing a renderer's pool", () => {
    const geo = fixture();
    try {
        for (const blocking of [false, true]) {
            const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
            try {
                renderer.mode = "raster";
                const { settings, stats } = renderer.virtualGeometry;
                settings.blocking = blocking; settings.maxUploadsPerFrame = 0; settings.poolMB = 1;
                const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
                camera.position.z = 2;
                scene.add(new VirtualMesh(geo, 0));
                renderer.render(scene, camera);
                expect([geo.pending, stats.residentPages]).toEqual(blocking ? [0, 1] : [1, 0]);
            } finally { renderer.dispose(); }
            expect(geo.pending).toBe(0);
        }
    } finally { geo.dispose(); }
});

it("virtual page failures > identifies the failed batch when only the second submitted page is missing", () => {
    const geo = fixture(), saved = readFile(geo.path);
    const pool = createBuffer({ size: geo.pageBytes * 2, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.Streaming });
    try {
        const offset = new DataView(geo.table("pages")).getUint32(24, true);
        writeFile(geo.path, saved.slice(0, offset));
        const backend = geo.setBackend("auto", pool);
        geo.loadPages(pool, [0], [0]);
        geo.loadPages(pool, [1], [1]);
        const received = [];
        while (geo.pending) received.push(...native.vgPollResults(geo.id, 2));
        const status = received.map(row => `${row.page}:${row.slot}:${row.errorCode}`).sort();
        console.log(`VG_BATCH_STATUS=${backend}:${status.join(",")}`);
        expect(status).toEqual(["0:0:", "1:1:NV-IO-0001"]);
    } finally { geo.dispose(); pool.dispose(); writeFile(geo.path, saved); }
});

it("virtual page failures > reports insufficient coarse capacity and reuses the same slot when the visible mesh changes", async () => {
    const geo = fixture();
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    try {
        renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;
        const { settings, stats } = renderer.virtualGeometry;
        settings.backend = "auto"; settings.blocking = true; settings.poolMB = 0.125;
        const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
        camera.position.z = 2;
        const a = new VirtualMesh(geo, 0, new MeshBasicMaterial({ color: 0xff0000 }));
        const b = new VirtualMesh(geo, 1, new MeshBasicMaterial({ color: 0x00ff00 }));
        scene.add(a, b);
        let code = "";
        try { renderer.render(scene, camera); } catch (e) { code = (e as { code: string }).code; }
        console.log(`VG_POOL_LIMIT=${code}:${geo.pending}:${stats.poolPages}:${stats.pagesLoaded}`);
        expect([code, geo.pending, stats.poolPages, stats.pagesLoaded]).toEqual(["NV-RENDER-0003", 0, 1, 0]);
        for (const mesh of [a, b, a]) {
            scene.remove(a, b); scene.add(mesh);
            renderer.render(scene, camera);
            const rgb = await linearSceneRgb(renderer);
            expect(rgb.length).toBe(768);
            expect(Math.max(...rgb.map((x, i) => Math.abs(x - (i % 3 === (mesh === a ? 0 : 1) ? 1 : 0))))).toBeLessThan(0.0005);
        }
        expect([stats.residentPages, stats.pagesLoaded, stats.pagesEvicted]).toEqual([1, 3, 2]);
    } finally { renderer.dispose(); geo.dispose(); }
});

it("virtual page failures > rejects inconsistent NVG1 tables before scheduling reads", () => {
    const geo = fixture(), saved = readFile(geo.path);
    const path = ".nova/vg/table118.nvg";
    try {
        const table = new DataView(saved).getUint32(24, true), last = saved.byteLength - 24;
        for (const [offset, value] of [[20, 3], [24, 0], [32, 1], [table + 48, 999], [table + 60, 3],
            [table + 160 + 44, 2], [last, 0], [last + 8, 0], [last + 12, geo.pageBytes + 1], [last + 16, 2]] as const) {
            const data = saved.slice(0);
            new DataView(data).setUint32(offset, value, true);
            writeFile(path, data);
            let code = "";
            try { VirtualGeometry.open(path).dispose(); } catch (e) { code = (e as { code: string }).code; }
            expect(code).toBe("NV-ASSET-0003");
        }
    } finally { writeFile(path, saved); geo.dispose(); }
});
