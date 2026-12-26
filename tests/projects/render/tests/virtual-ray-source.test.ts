import { linearSceneRgb } from "./linear-scene-rgb";
import { BufferAttribute, Color, DataTexture, DoubleSide, InstancedMesh, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

// The grid patch spans x = [-1,1] with u = (x+1)/2. The camera at x = +/-0.5 sees the red or green half. The GGX lobe has finite width.
async function sample(geo: VirtualGeometry, mode: "reference" | "hybrid" | "pt" | "raster", x: number, mirror: boolean, control = false): Promise<number[]> {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = mode;
    renderer.antialiasing = "none"; renderer.autoExposure = false; renderer.ao.enabled = false; renderer.gi.enabled = false;
    renderer.caustics.enabled = false; renderer.radianceCache.enabled = false; renderer.rayTracedGi = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = mirror ? 2 : 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 32;
    renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
    try {
        const texture = new DataTexture(new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]), 2, 1, "rgba32f");
        texture.generateMipmaps = false; texture.magFilter = texture.minFilter = "nearest";
        const material = new MeshBasicMaterial({ color: 0xffffff, map: texture, side: DoubleSide });
        const scene = new Scene(), camera = new PerspectiveCamera(2, 1, 0.01, 20);
        scene.background = new Color(0, 0, 0); camera.position.set(x, 0, mirror ? 1 : 2);
        const terrain = new VirtualMesh(geo, 0, material);
        let target = mirror && mode !== "reference" ? terrain.rayProxy(128)! : terrain;
        if (control) {
            // Reconstruct UVs from geometry alone, including GGX samples landing on the other half of the patch.
            const mesh = terrain.referenceMesh()!.geometry.clone(), positions = mesh.getAttribute("position")!;
            const uv = new Float32Array(positions.count * 2);
            for (let k = 0; k < positions.count; k++) uv.set([(positions.getX(k) + 1) / 2, (positions.getZ(k) + 1) / 2], k * 2);
            mesh.setAttribute("uv", new BufferAttribute(uv, 2));
            target = new InstancedMesh(mesh, material, 1);
        }
        target.rotation.x = mirror ? -Math.PI / 2 : Math.PI / 2;
        if (mirror) {
            target.position.z = 3;
            scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshPhysicalMaterial({ color: 0xffffff, metalness: 1, roughness: 0 })));
        }
        scene.add(target);
        renderer.render(scene, camera);
        return await linearSceneRgb(renderer);
    } finally { renderer.dispose(); }
}

it("virtual ray sources > uses the project grid UV for both the visible surface and the mirror", async () => {
    const rows: object[] = [], failures: string[] = [];
    const grid = new PlaneGeometry(2, 2, 16, 16);
    const uv = grid.getAttribute("uv")!, pos = grid.getAttribute("position")!;
    for (let i = 0; i < pos.count; ++i) {
        pos.array.set([2 * uv.getX(i) - 1, 0, 2 * uv.getY(i) - 1], 3 * i);
        grid.getAttribute("normal")!.array.set([0, 1, 0], 3 * i);
    }
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/grid117.nvg", [grid], { threads: 1 });
    try {
        for (const mode of ["raster", "hybrid", "pt", "reference"] as const) for (const mirror of [false, true]) for (const x of [-0.5, 0.5]) {
            if (mode === "raster" && mirror) continue;
            const values = await sample(geo, mode, x, mirror);
            const limit = mode === "reference" ? 0.000002 : mirror ? 0.02 : 0.0005;
            // The reference samples a finite GGX lobe, not an infinite ideal mirror. Keep absolute energy as a separate diagnostic.
            const expected = values.map((_, i) => i % 3 === (x < 0 ? 0 : 1) ? 1 : 0);
            const absolute = Math.max(...values.map((v, i) => Math.abs(v - expected[i]!)));
            const control = mirror && mode === "reference" ? await sample(geo, mode, x, mirror, true) : expected;
            const worst = Math.max(...values.map((v, i) => Math.abs(v - control[i]!)));
            const mean = values.reduce((a, b) => a + b, 0) / 256;
            const expectedChannel = values.reduce((sum, v, i) => sum + (i % 3 === (x < 0 ? 0 : 1) ? v : 0), 0) / 256;
            if (values.length !== 768 || !Number.isFinite(worst) || worst > limit || !(mean > 0.98 && mean < 1.02 && expectedChannel > 0.98)) failures.push(`${mode}:${mirror}:${x}`);
            rows.push({ mode, mirror, x, worst, absolute, mean, expectedChannel, limit, sample: values.slice(0, 3) });
            writeFile(".nova/virtual-ray-source.json", JSON.stringify({ rows, failures }));
        }
    } finally { geo.dispose(); }
    expect(failures).toEqual([]);
});
