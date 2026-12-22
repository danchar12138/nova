import { Color, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
import { readFile, writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

function create() {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = "reference"; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 8;
    const vg = renderer.virtualGeometry;
    vg.settings.backend = "cpu"; vg.settings.blocking = true; vg.settings.poolMB = 0.125;
    const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
    camera.position.z = 2; scene.background = new Color(0,0,0);
    return { renderer, vg, scene, camera };
}

it("virtual reference isolation > uses multiple complete sources even when the raster page pool cannot contain their roots", async () => {
    const { renderer, vg, scene, camera } = create();
    const a = VirtualGeometry.bakeMeshes(".nova/vg/first121.nvg", [new PlaneGeometry(4, 4), new PlaneGeometry(2, 2)]);
    const b = VirtualGeometry.bakeMeshes(".nova/vg/second121.nvg", [new PlaneGeometry(3, 3)]);
    try {
        const red = new VirtualMesh(a, 0, new MeshBasicMaterial({ color: 0xff0000 }));
        const green = new VirtualMesh(a, 1, new MeshBasicMaterial({ color: 0x00ff00 }));
        const blue = new VirtualMesh(b, 0, new MeshBasicMaterial({ color: 0x0000ff }));
        red.position.z = -1; blue.position.z = 0.25;
        scene.add(red, green, blue);
        for (const [mesh, channel] of [[blue, 2], [green, 1], [red, 0]] as const) {
            renderer.render(scene, camera);
            const values = await linearSceneRgb(renderer);
            expect(values.length).toBe(768);
            expect(Math.max(...values.map((x, i) => Math.abs(x - (i % 3 === channel ? 1 : 0))))).toBeLessThan(0.000002);
            expect([vg.active, vg.stats.poolPages, vg.stats.pagesLoaded, vg.stats.instances, a.pending, b.pending]).toEqual([false, 0, 0, 0, 0, 0]);
            scene.remove(mesh);
        }
    } finally { renderer.dispose(); a.dispose(); b.dispose(); }
});

it("virtual reference isolation > ignores raster-only data loss but reports it in raster and permits same-renderer recovery", async () => {
    const { renderer, vg, scene, camera } = create();
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/raster121.nvg", [new PlaneGeometry(4, 4)]);
    const bytes = readFile(geo.path);
    try {
        scene.add(new VirtualMesh(geo, 0, new MeshBasicMaterial({ color: 0xffffff })));
        writeFile(geo.path, new Uint8Array(0));
        renderer.render(scene, camera);
        const values = await linearSceneRgb(renderer);
        expect(values.length).toBe(768);
        expect(Math.max(...values.map(x => Math.abs(x - 1)))).toBeLessThan(0.000002);
        expect([vg.active, vg.stats.poolBytes, vg.stats.pagesLoaded, vg.stats.pagesFailed]).toEqual([false, 0, 0, 0]);
        renderer.mode = "raster";
        let code = "";
        try { renderer.render(scene, camera); } catch (e) { code = (e as {code: string}).code; }
        expect(code).toBe("NV-IO-0001");
        expect([vg.stats.poolPages, vg.stats.pagesFailed, vg.stats.residentPages]).toEqual([1, 1, 0]);
        writeFile(geo.path, bytes);
        for (const mode of ["raster", "reference", "raster"] as const) {
            renderer.mode = mode;
            renderer.render(scene, camera);
            const frame = await linearSceneRgb(renderer);
            expect(frame.length).toBe(768);
            expect(Math.max(...frame.map(x => Math.abs(x - 1)))).toBeLessThan(0.0005);
            expect(vg.active).toBe(mode !== "reference");
            expect(vg.stats.pagesLoaded).toBe(1);
        }
    } finally { writeFile(geo.path, bytes); renderer.dispose(); geo.dispose(); }
});

it("virtual reference isolation > keeps explicit settings but not previous samples across mode switches", async () => {
    const { renderer, scene, camera } = create();
    try {
        const tracer = renderer.reference;
        tracer.spp = 6; tracer.samplesPerFrame = 3; tracer.sampleOffset = 31;
        tracer.maxBounces = 2; tracer.maxRadiance = 16; tracer.fog = renderer.fog;
        renderer.fog.enabled = false;
        scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0xff0000 })));
        for (let cycle = 0; cycle < 2; cycle++) {
            renderer.mode = "reference";
            for (const n of [3, 6]) {
                renderer.render(scene, camera);
                const frame = await renderer.reference.readRadiance();
                expect([frame.samples, frame.sampleOffset, frame.maxBounces, frame.maxRadiance, tracer.converged]).toEqual([n, 31, 2, 16, n === 6]);
                expect(frame.pixels.length).toBe(768);
                expect(Math.max(...frame.pixels.map((x, i) => Math.abs(x - (i % 3 === 0 ? 1 : 0))))).toBeLessThan(0.000002);
            }
            renderer.mode = "raster";
            expect([tracer.samples, tracer.converged, renderer.reference === tracer, renderer.reference.fog === renderer.fog]).toEqual([0, false, true, true]);
            renderer.render(scene, camera);
            await linearSceneRgb(renderer);
        }
    } finally { renderer.dispose(); }
});

it("virtual reference isolation > resumes a still raster draw after empty frames and explicit disable", async () => {
    const { renderer, vg, scene, camera } = create();
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/resume121.nvg", [new PlaneGeometry(4, 4)]);
    try {
        renderer.mode = "raster";
        const mesh = new VirtualMesh(geo, 0, new MeshBasicMaterial({ color: 0x00ff00 }));
        scene.add(mesh);
        for (const [visible, enabled] of [[true, true], [false, true], [true, true], [true, false], [true, true]] as const) {
            mesh.visible = visible; vg.settings.enabled = enabled;
            renderer.render(scene, camera);
            const frame = await linearSceneRgb(renderer);
            expect(frame.length).toBe(768);
            expect(Math.max(...frame.map((x, i) => Math.abs(x - (visible && enabled && i % 3 === 1 ? 1 : 0))))).toBeLessThan(0.0005);
            expect([vg.active, vg.stats.instances, vg.stats.pagesLoaded]).toEqual([visible && enabled, visible && enabled ? 1 : 0, 1]);
        }
    } finally { renderer.dispose(); geo.dispose(); }
});
