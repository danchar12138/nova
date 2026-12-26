import {
    Color, DataTexture, GpuObject, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer,
    Scene, SlangMaterial, VirtualTextureSystem,
} from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

// Test only. Retain live wrappers before teardown so V8 GC cannot turn a missed dispose into a false success.
// No injected hooks, private field names, production counters, or changes to the renderer ownership model.
function snapshot(root: object, held: Set<GpuObject>): void {
    const seen = new Set<object>();
    function visit(value: unknown): void {
        if (!value || typeof value !== "object" || seen.has(value)) return;
        seen.add(value);
        if (value instanceof GpuObject) { if (!value.disposed) held.add(value); return; }
        if (value instanceof VirtualTextureSystem || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return;
        if (value instanceof Map || value instanceof Set) { for (const item of value.values()) visit(item); return; }
        for (const field of Object.values(value)) visit(field);
    }
    visit(root);
}

it("renderer ownership > releases resources after render, resize, mode changes and teardown without depending on GC", async () => {
    const rows: object[] = [], failures: string[] = [];
    const routes = [["raster"], ["hybrid"], ["pt"], ["reference"], ["reference", "pt", "hybrid", "raster", "reference"]] as const;
    for (const route of routes) {
        const renderer = new Renderer({ width: 16, height: 16, present: false });
        const scene = new Scene(); scene.background = new Color(0, 0, 0);
        const camera = new PerspectiveCamera(45, 1, 0.01, 10); camera.position.z = 1;
        const tex = () => new DataTexture(new Uint8Array([0, 200, 40, 255]), 1, 1);
        const main = new Mesh(new PlaneGeometry(2, 2), new MeshPhysicalMaterial({ roughnessMap: tex(), metalnessMap: tex() }));
        const project = new Mesh(new PlaneGeometry(0.5, 0.5), new SlangMaterial({
            file: "graphics-variant.slang", defines: ["LEVEL=2"], raySurface: { module: "probeEmission", entry: "probeEmit", params: [2, 4, 0, 1] },
        }));
        project.position.z = 0.1;
        const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.z = 2;
        scene.add(main, project, lamp);
        const held = new Set<GpuObject>(); snapshot(renderer, held);
        try {
            for (const mode of route) {
                renderer.mode = mode;
                if (mode === "reference") renderer.reference.spp = renderer.reference.samplesPerFrame = 1;
                for (const size of [16, 24]) {
                    renderer.resize(size, size); renderer.render(scene, camera);
                    const image = await renderer.sceneColor.read(); expect(image.width).toBe(size);
                    snapshot(renderer, held);
                }
            }
        } finally { renderer.dispose(); }
        const pending = Array.from(held).filter(obj => !obj.disposed).map(obj => obj.name).sort();
        const name = route.join("/");
        rows.push({ route: name, observed: held.size, pending });
        writeFile(".nova/renderer-ownership.json", JSON.stringify({ schema: 1, cases: rows }));
        if (pending.length || held.size < 10) failures.push(name);
    }
    expect(failures).toEqual([]);
});
