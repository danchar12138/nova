import { Color, GLTFLoader, Mesh, PerspectiveCamera, Renderer, Scene, SkinnedMesh, reloadAsset, VirtualGeometry, VirtualMesh } from "nova";
import { readFile, writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

// Numeric, project-local input: no image, third-party asset or prebuilt mesh.
const cases = ["rgb", "rgba8", "rgba16", "zero", "morph", "skin", "plain", "mixed", "bad", "legacySkin", "legacyMorph", "gradientSkin"] as const;
type Case = typeof cases[number];
async function fixture(kind: Case) {
    const views: object[] = [], accessors: object[] = [], bytes: number[] = [];
    function add(array: Float32Array | Uint8Array | Uint16Array, size: number, normalized = false) {
        const bufferView = views.length;
        while (bytes.length % 4) bytes.push(0);
        views.push({ buffer: 0, byteOffset: bytes.length, byteLength: array.byteLength });
        bytes.push(...new Uint8Array(array.buffer));
        accessors.push({ bufferView, componentType: array instanceof Float32Array ? 5126 : array instanceof Uint8Array ? 5121 : 5123,
            type: size === 1 ? "SCALAR" : `VEC${size}`, count: array.length / size, normalized });
        return bufferView;
    }
    const attribute = (values: number[]) => Array.from({ length: 4 * values.length }, (_, i) => values[i % values.length]!);
    const pos = add(new Float32Array([-2,-2,0, 2,-2,0, 2,2,0, -2,2,0]), 3);
    const indices = add(new Uint16Array([2,3,0, 0,1,2]), 1);
    const skinned = kind === "skin" || kind === "legacySkin" || kind === "gradientSkin";
    const attributes: Record<string, number> = { POSITION: pos };
    if (kind === "rgba8" || kind === "bad") attributes.COLOR_0 = add(new Uint8Array(attribute([64,128,255,0])), 4, kind !== "bad");
    else if (kind === "rgba16") attributes.COLOR_0 = add(new Uint16Array(attribute([16384,32768,65535,32768])), 4, true);
    else if (kind === "zero") attributes.COLOR_0 = add(new Float32Array(16), 4);
    else if (kind === "mixed" || kind === "gradientSkin") attributes.COLOR_0 = add(new Float32Array([0,0,0, 1,0,0, 1,1,0, 0,1,0]), 3);
    else if (kind !== "plain" && !kind.startsWith("legacy")) attributes.COLOR_0 = add(new Float32Array(attribute([0.25,0.5,1])), 3);
    if (skinned) {
        attributes.JOINTS_0 = add(new Uint8Array(16), 4);
        attributes.WEIGHTS_0 = add(new Float32Array(attribute([1,0,0,0])), 4);
    }
    const morph = kind === "morph" || kind === "legacyMorph";
    const targets = morph ? [{ POSITION: add(new Float32Array(attribute([0,0,0.5])), 3) }] : undefined;
    const primitives: object[] = [{ attributes, indices, material: 0, targets }];
    if (kind === "mixed") primitives.push({ attributes: { POSITION: pos }, indices, material: 0 });
    const stem = `color125-${kind}`;
    const model = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0,1] }], nodes: [{ mesh: 0, skin: skinned ? 0 : undefined }, { name: "joint", translation: [0,0,0.25] }],
        meshes: [{ name: "probe", primitives, weights: morph ? [1] : undefined }], skins: skinned ? [{ joints: [1] }] : undefined,
        materials: [{ doubleSided: true, extensions: { KHR_materials_unlit: {} } }], extensionsUsed: ["KHR_materials_unlit"],
        buffers: [{ uri: stem + ".bin", byteLength: bytes.length }], bufferViews: views, accessors };
    writeFile(`.nova/${stem}.bin`, new Uint8Array(bytes));
    writeFile(`.nova/${stem}.gltf`, JSON.stringify(model));
    const result = await new GLTFLoader().loadAsync(`.nova/${stem}.gltf`), meshes: Mesh[] = [];
    result.scene.traverse(o => { if (o instanceof Mesh) meshes.push(o); });
    return { result, meshes };
}

it("gltf vertex colors > keeps source alignment after remap and isolates shared materials", async () => {
    const { meshes } = await fixture("mixed");
    expect(meshes.length).toBe(2);
    const [a,b] = meshes;
    expect([a!.material.vertexColors, b!.material.vertexColors, b!.geometry.hasAttribute("color")]).toEqual([true,false,false]);
    for (const g of [a!.geometry, a!.geometry.clone()]) {
        const pos = g.getAttribute("position")!, color = g.getAttribute("color")!;
        expect(color.itemSize).toBe(4);
        for (let i = 0; i < 4; i++) expect(Array.from(color.array.slice(i * 4, i * 4 + 4))).toEqual([pos.getX(i) > 0 ? 1 : 0, pos.getY(i) > 0 ? 1 : 0, 0, 1]);
    }
});

it("gltf vertex colors > reports an invalid color stream without losing valid geometry", async () => {
    const { meshes, result } = await fixture("bad");
    expect(meshes.length).toBe(1);
    expect(meshes[0]!.geometry.hasAttribute("color")).toBe(false);
    expect(result.validation.some(f => f.code === "vertex-color")).toBe(true);
    expect(result.validation.some(f => f.code === "base-color-bright")).toBe(false);
});

it("gltf vertex colors > actual RGB survives loading, deformation and virtual rebaking in every mode", async () => {
    const camera = new PerspectiveCamera(10, 1, 0.01, 20); camera.position.z = 2;
    const rows: object[] = [], failures: string[] = [];
    for (const kind of ["rgb", "rgba8", "rgba16", "zero", "morph", "skin", "plain", "legacySkin", "legacyMorph", "virtual"] as const) {
        const { meshes, result } = await fixture(kind === "virtual" ? "rgba8" : kind);
        const mesh = meshes[0]!, scene = new Scene(); scene.background = new Color(0,0,0);
        const geo = kind === "virtual" ? VirtualGeometry.bakeMeshes(".nova/vg/color125.nvg", [mesh.geometry]) : null;
        const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
        try {
            renderer.antialiasing = "none"; renderer.autoExposure = false;
            renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.radianceCache.enabled = renderer.rayTracedGi = false;
            renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
            renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 8;
            result.animator?.update(0);
            scene.add(geo ? new VirtualMesh(geo, 0, mesh.material) : result.scene);
            const expected = kind === "zero" ? [0,0,0] : (kind === "plain" || kind.startsWith("legacy")) ? [1,1,1] : kind === "rgba16" ? [16384/65535,32768/65535,1] :
                kind === "rgba8" || kind === "virtual" ? [64/255,128/255,1] : [0.25,0.5,1];
            for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
                renderer.mode = mode; renderer.render(scene, camera);
                const rgb = await linearSceneRgb(renderer);
                if (mode === "raster" && mesh instanceof SkinnedMesh) {
                    const transformed = new Float32Array(await mesh.deformedGeometry.deformed!.read());
                    expect([0,1,2,3].map(i => transformed[i * 16 + 2])).toEqual(new Array(4).fill(mesh.skin ? 0.25 : 0.5));
                }
                const error = Math.max(...rgb.map((x,i) => Math.abs(x - expected[i % 3]!)));
                rows.push({ kind, mode, error, actual: rgb.slice(0,3) });
                if (rgb.length !== 768 || !(error <= 0.0005)) failures.push(`${kind}:${mode}`);
                writeFile(".nova/color125.json", JSON.stringify({ rows, failures }));
            }
        } finally {
            renderer.dispose(); geo?.dispose();
            if (mesh instanceof SkinnedMesh) mesh.deformedGeometry.dispose();
            result.animator?.dispose(); result.skeleton?.dispose();
        }
    }
    expect(failures).toEqual([]);
});

it("gltf vertex colors > packed skin colors follow reordered positions and survive a renderer replacement", async () => {
    const { result, meshes } = await fixture("gradientSkin");
    const mesh = meshes[0] as SkinnedMesh, scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
    scene.add(result.scene); camera.position.z = 2; result.animator!.update(0);
    try {
        for (let cycle = 0; cycle < 2; cycle++) {
            const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
            try {
                renderer.mode = "raster"; renderer.gi.enabled = renderer.ao.enabled = false;
                renderer.render(scene, camera);
                const buffer = await mesh.deformedGeometry.deformed!.read();
                const values = new Float32Array(buffer), words = new Uint16Array(buffer);
                for (let i = 0; i < 4; i++) {
                    expect(Array.from(words.subarray(i * 32 + 28, i * 32 + 32))).toEqual([
                        values[i * 16]! > 0 ? 0x3c00 : 0, values[i * 16 + 1]! > 0 ? 0x3c00 : 0, 0, 0x3c00]);
                }
            } finally { renderer.dispose(); }
        }
    } finally { mesh.deformedGeometry.dispose(); result.animator!.dispose(); result.skeleton!.dispose(); }
});

it("gltf vertex colors > hot reload splits a shared material when one primitive gains color", async () => {
    await fixture("mixed");
    const path = ".nova/color125-reload.gltf", original = new TextDecoder().decode(readFile(".nova/color125-mixed.gltf"));
    const plain = JSON.parse(original); delete plain.meshes[0].primitives[0].attributes.COLOR_0;
    writeFile(path, JSON.stringify(plain));
    const model = await new GLTFLoader().loadAsync(path), meshes: Mesh[] = [];
    model.scene.traverse(o => { if (o instanceof Mesh) meshes.push(o); });
    expect(meshes[0]!.material === meshes[1]!.material).toBe(true);
    writeFile(path, original);
    expect(reloadAsset(path).some(event => event.ok)).toBe(true);
    expect(meshes.map(m => [m.geometry.hasAttribute("color"), m.material.vertexColors])).toEqual([[true,true],[false,false]]);
});
