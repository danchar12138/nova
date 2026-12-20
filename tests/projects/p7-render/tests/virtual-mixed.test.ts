import { linearSceneRgb } from "./linear-scene-rgb";
import { BufferAttribute, Color, DataTexture, DirectionalLight, DoubleSide, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

async function sample(mode: "raster" | "hybrid" | "pt" | "reference", kind: "uv" | "normal" | "carry", mixed: boolean): Promise<number[]> {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = mode;
    renderer.antialiasing = "none"; renderer.autoExposure = false; renderer.ao.enabled = false; renderer.gi.enabled = false;
    renderer.caustics.enabled = false; renderer.radianceCache.enabled = false; renderer.rayTracedGi = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
    const a = new PlaneGeometry(4, 4, 4, 4), b = new PlaneGeometry(2, 2, 2, 2);
    if (mixed) { b.deleteAttribute("uv"); b.deleteAttribute("normal"); }
    const uv = new Float32Array(a.vertexCount * 2), normal = new Float32Array(a.vertexCount * 3);
    for (let k = 0; k < a.vertexCount; k++) {
        uv.set([kind === "carry" ? 1.9999 : 0.75, 0.5], k * 2);
        normal.set([0.6, 0, 0.8], k * 3);
    }
    a.setAttribute("uv", new BufferAttribute(uv, 2)); a.setAttribute("normal", new BufferAttribute(normal, 3));
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/mixed116.nvg", [a, b], { threads: 1 });
    try {
        const texture = new DataTexture(new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]), 2, 1, "rgba32f");
        texture.generateMipmaps = false; texture.magFilter = texture.minFilter = "nearest";
        if (kind === "carry") {
            texture.repeat[0] = 0.45;
            texture.offset[0] = -0.1;
        }
        const material = kind !== "normal" ? new MeshBasicMaterial({ color: 0xffffff, map: texture, side: DoubleSide }) :
            new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, metalness: 0, side: DoubleSide });
        const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
        scene.background = new Color(0, 0, 0); camera.position.z = 2;
        scene.add(new VirtualMesh(geo, 0, material));
        if (kind === "normal") {
            const sun = new DirectionalLight(0xffffff, Math.PI);
            sun.position.set(-1, 0, 1); sun.angularSize = 0; scene.add(sun);
        }
        renderer.render(scene, camera);
        expect(b.hasAttribute("uv")).toBe(!mixed); expect(b.hasAttribute("normal")).toBe(!mixed);
        return await linearSceneRgb(renderer);
    } finally { renderer.dispose(); geo.dispose(); }
}

it("virtual bake identity > keeps authored UV and normal when a different mesh omits them", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) for (const kind of ["uv", "normal", "carry"] as const) {
        const expected = await sample(mode, kind, false), mixed = await sample(mode, kind, true);
        const difference = Math.max(...mixed.map((v, i) => Math.abs(v - expected[i]!)));
        const absolute = kind !== "normal" ? Math.max(...mixed.map((v, i) => Math.abs(v - (i % 3 === 1 ? 1 : 0)))) : null;
        if (mixed.length !== 768 || expected.length !== 768 || !Number.isFinite(difference) || difference > 0.002 ||
            (absolute !== null && absolute > 0.0005) || (kind === "normal" && Math.max(...expected) < 0.01)) failures.push(`${mode}:${kind}`);
        rows.push({ mode, kind, difference, absolute, expected: expected.slice(0, 3), mixed: mixed.slice(0, 3) });
        writeFile(".nova/virtual-mixed.json", JSON.stringify({ rows, failures }));
    }
    expect(failures).toEqual([]);
});
