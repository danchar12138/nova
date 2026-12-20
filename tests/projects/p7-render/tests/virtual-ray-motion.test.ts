import { Color, DoubleSide, Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

// A perfect mirror reflects a red unlit plane. Moving the plane ten metres sideways removes every hit.
async function reflection(mesh: VirtualMesh, mode: "hybrid" | "pt" | "reference"): Promise<number[]> {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = mode;
    renderer.autoExposure = false; renderer.antialiasing = "none"; renderer.gi.enabled = false; renderer.ao.enabled = false;
    renderer.caustics.enabled = false; renderer.radianceCache.enabled = false; renderer.rayTracedGi = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 2;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 64;
    try {
        const scene = new Scene(); scene.background = new Color(0, 0, 0);
        const camera = new PerspectiveCamera(2, 1, 0.01, 20); camera.position.z = 1;
        const proxy = mode === "reference" ? mesh.referenceMesh()! : mesh.rayProxies(0, 0, 1)[0]!;
        proxy.rayCullBack = false;
        scene.add(proxy);
        scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshPhysicalMaterial({ color: 0xffffff, metalness: 1, roughness: 0 })));
        renderer.render(scene, camera);
        if (mode === "reference") return Array.from((await renderer.reference.readRadiance()).pixels);
        const image = await renderer.sceneColor.read(), data = new DataView(image.data), values: number[] = [];
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let c = 0; c < 3; c++) {
            const bits = data.getUint16(y * image.rowPitch + x * 8 + c * 2, true), exponent = (bits >>> 10) & 31;
            values.push((bits & 32768 ? -1 : 1) * (exponent === 31 ? NaN : ((bits & 1023) + (exponent ? 1024 : 0)) * 2 ** (Math.max(1, exponent) - 25)));
        }
        return values;
    } finally { renderer.dispose(); }
}

it("virtual ray updates > moves a reflected target after an interleaved single proxy read", async () => {
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/ray-motion115.nvg", [new PlaneGeometry(4, 4, 12, 12)], { threads: 1 });
    const rows: object[] = [], failures: string[] = [];
    try {
        for (const mode of ["hybrid", "pt", "reference"] as const) {
            const mesh = new VirtualMesh(geo, 0, new MeshBasicMaterial({ color: 0xff0000, side: DoubleSide }));
            mesh.rayLodTriangles = [16];
            for (const x of [10, 0, -10, 0]) {
                mesh.setMatrixAt(0, new Matrix4().makeRotationY(Math.PI).setPosition(x, 0, 3));
                mesh.rayProxy(16);
                const values = await reflection(mesh, mode);
                const worst = Math.max(...values.map((v, i) => Math.abs(v - (i % 3 === 0 && x === 0 ? 1 : 0))));
                const limit = mode === "reference" ? 0.000002 : x === 0 ? 0.02 : 0.0005;
                rows.push({ mode, x, worst, limit, length: values.length, sample: values.slice(0, 3) });
                if (values.length !== 768 || !Number.isFinite(worst) || worst > limit) failures.push(`${mode}:${x}`);
                writeFile(".nova/virtual-ray-motion.json", JSON.stringify({ rows, failures }));
            }
        }
    } finally { geo.dispose(); }
    expect(failures).toEqual([]);
});

it("virtual ray updates > rejects missing ray sources and retries after attaching the authored container", async () => {
    const baked = VirtualGeometry.bakeMeshes(".nova/vg/ray-source115.nvg", [new PlaneGeometry(4, 4, 12, 12)], { threads: 1 });
    const disk = VirtualGeometry.open(baked.path);
    const results: string[] = [];
    try {
        for (const mode of ["reference", "hybrid", "pt", "raster"] as const) {
            const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
            try {
                renderer.mode = mode;
                renderer.reference.spp = renderer.reference.samplesPerFrame = 1;
                renderer.virtualGeometry.settings.backend = "cpu";
                renderer.virtualGeometry.settings.blocking = true;
                renderer.virtualGeometry.settings.poolMB = 1;
                const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.1, 10);
                camera.position.z = 2;
                const mesh = new VirtualMesh(disk, 0, new MeshBasicMaterial({ color: 0xffffff }));
                scene.add(mesh);
                let code = "ok";
                try { renderer.render(scene, camera); } catch (error) { code = (error as { code: string }).code; }
                results.push(`${mode}:${code}`);
                if (code === "NV-RENDER-0003") {
                    mesh.geometry = baked;
                    renderer.render(scene, camera);
                }
                if (mode === "reference") {
                    const frame = await renderer.reference.readRadiance();
                    expect(frame.pixels[0]!).toBeGreaterThan(0.9);
                } else {
                    const frame = await renderer.sceneColor.read();
                    expect(new DataView(frame.data).getUint16(0, true)).toBeGreaterThan(0);
                }
            } finally { renderer.dispose(); }
        }
    } finally { disk.dispose(); baked.dispose(); }
    expect(results).toEqual(["reference:NV-RENDER-0003", "hybrid:NV-RENDER-0003", "pt:NV-RENDER-0003", "raster:ok"]);
});
