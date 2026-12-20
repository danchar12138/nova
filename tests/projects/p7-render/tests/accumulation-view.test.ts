import { Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("accumulation view > mirrored camera positions cannot reuse converged pixels even without fog", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(2, 1, 0.001, 10);
    const rows: object[] = [], failures: string[] = [];
    for (const side of [-1, 1]) {
        const target = new Mesh(new PlaneGeometry(1, 3), new MeshBasicMaterial({ color: side < 0 ? 0xff0000 : 0x00ff00 }));
        target.position.x = side * 0.75; scene.add(target);
    }
    for (const mode of ["reference", "pt"] as const) {
        const renderer = new Renderer({ width: 8, height: 8, present: false, upscaler: "off" });
        renderer.mode = mode; renderer.autoExposure = false; renderer.antialiasing = "none";
        renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.radianceCache.enabled = false;
        if (mode === "pt") { renderer.pt.accumulate = true; renderer.pt.accumulateAfter = 1; }
        else { renderer.reference.samplesPerFrame = 1; renderer.reference.spp = 2; renderer.reference.maxBounces = 0; }
        try {
            for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [-1, -1]] as const) {
                camera.position.set(x * 0.75, y * 0.75, 1);
                for (const frame of [1, 2]) {
                    renderer.render(scene, camera);
                    const image = await linearSceneRgb(renderer);
                    const samples = mode === "pt" ? renderer.ptSamples : renderer.reference.samples;
                    const worst = Math.max(...image.map((v, i) => Math.abs(v - (i % 3 === (x > 0 ? 1 : 0) ? 1 : 0))));
                    rows.push({ mode, x, y, frame, samples, rgb: image.slice(0, 3), worst });
                    if (samples !== frame || worst > 0.001) failures.push(`${mode}:${x},${y}:${frame}`);
                }
            }
        } finally { renderer.dispose(); }
    }
    writeFile(".nova/view133.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
});
