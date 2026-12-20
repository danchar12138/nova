import {
    Color, DataTexture, Group, InstancedMesh, Material, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
    OpenPBRMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SlangMaterial,
    inspectMaterialSupport, inspectSceneMaterials,
} from "nova";
import { GpuSceneResources, MATERIAL_FLOATS } from "nova/render/gpuscene";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

const codes = (material: Material) => inspectMaterialSupport(material).limitations.map(row => row.code);
const texture = () => new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);

it("material support > classifies built-in encodings without claiming quality", () => {
    for (const material of [new MeshBasicMaterial(), new MeshStandardMaterial(), new MeshPhysicalMaterial(), new OpenPBRMaterial()]) {
        const report = inspectMaterialSupport(material);
        expect(report.primary).toEqual({ raster: "builtin", hybrid: "builtin", pt: "builtin", reference: "builtin" });
        expect(report.rayHit).toBe("builtin"); expect(report.limitations).toEqual([]);
    }
    expect(codes(new Material())).toEqual(["unrecognized-material"]);
    class ProjectMaterial extends MeshStandardMaterial {}
    expect(inspectMaterialSupport(new ProjectMaterial()).rayHit).toBe("builtin");
});

it("material support > exposes custom forward versus ray handling without executing callbacks", () => {
    let calls = 0;
    const material = new SlangMaterial({ file: "not-compiled.slang", params: () => { calls++; return {}; } });
    const version = material.version;
    const report = inspectMaterialSupport(material);
    expect(report.primary).toEqual({ raster: "custom-forward", hybrid: "custom-forward", pt: "custom-forward", reference: "default-material" });
    expect(report.rayHit).toBe("default-material"); expect(codes(material)).toEqual(["custom-shader-ray-fallback"]);
    expect(calls).toBe(0); expect(material.version).toBe(version);
});

it("material support > reports active encoding losses and returns fresh data after edits", () => {
    const material = new MeshPhysicalMaterial();
    material.dispersion = 0.7; material.clearcoatNormalMap = texture(); material.normalMap = texture();
    material.normalScale.set(1, 2); material.roughnessMap = texture(); material.metalnessMap = texture();
    const before = inspectMaterialSupport(material);
    expect(before.limitations[0]!.affects).toBe("playable-builtin-surfaces");
    expect(before.limitations.map(row => row.code)).toEqual(["dispersion-not-rendered"]);
    material.dispersion = 0; material.clearcoatNormalMap = null; material.normalScale.set(1, 1); material.metalnessMap = material.roughnessMap;
    expect(codes(material)).toEqual([]); expect(before.limitations.map(row => row.code)).toEqual(["dispersion-not-rendered"]);
    const json = JSON.parse(JSON.stringify(before)); expect(json.materialId).toBe(material.id);
});

it("material support > groups identity and follows visibility, empty sets and reference proxy rules", () => {
    const scene = new Scene(), geometry = new PlaneGeometry(1, 1), material = new MeshStandardMaterial();
    const a = new Mesh(geometry, material), b = new InstancedMesh(geometry, material, 3);
    const invisible = new Group(); invisible.visible = false; invisible.add(new Mesh(geometry, new SlangMaterial({ file: "hidden.slang" })));
    const hiddenMaterial = new MeshBasicMaterial(); hiddenMaterial.visible = false;
    const proxy = new Mesh(geometry, material); proxy.rayProxy = proxy.rayOnly = true;
    const empty = new InstancedMesh(geometry, new Material(), 1); empty.count = 0;
    scene.add(a, b, invisible, new Mesh(geometry, hiddenMaterial), proxy, empty);
    const raster = inspectSceneMaterials(scene, "raster"), reference = inspectSceneMaterials(scene, "reference");
    expect(raster.materials.length).toBe(1); expect(raster.materials[0]!.objects.map(o => o.instances)).toEqual([1, 3, 1]);
    expect(reference.materials[0]!.objects.map(o => o.id)).toEqual([a.id, b.id]); expect(reference.mode).toBe("reference");
    expect(scene.children.length).toBe(6); expect(proxy.rayOnly).toBe(true);
});

it("material support > verifies reported losses against actual GPU material packing", () => {
    const resources = new GpuSceneResources();
    const pack = (material: Material) => {
        const floats = new Float32Array(MATERIAL_FLOATS); resources.packMaterial(material, floats, new Uint32Array(floats.buffer), 0, false);
        return Array.from(new Uint32Array(floats.buffer));
    };
    try {
        const material = new MeshPhysicalMaterial({ clearcoat: 1 });
        const initial = pack(material); material.dispersion = 1; material.clearcoatNormalMap = texture();
        const packed = pack(material);
        expect(packed[83]).toBe(0x3f800000); packed[83] = initial[83]!;
        expect(packed[126]! > 0).toBe(true); expect(packed[127]).toBe(0x3f800000);
        packed[126] = initial[126]!; packed[127] = initial[127]!; expect(packed).toEqual(initial);
        material.normalMap = texture(); const normal = pack(material); material.normalScale.y = 5; const independent = pack(material);
        expect(independent[18] === normal[18]).toBe(false); independent[18] = normal[18]; expect(independent).toEqual(normal);
        material.roughnessMap = texture(); material.metalnessMap = texture(); const shared = pack(material);
        material.metalnessMap = texture(); const separate = pack(material);
        expect(separate[19] === shared[19]).toBe(false); separate[19] = shared[19]; expect(separate).toEqual(shared);
        expect(codes(material).length).toBe(1);
    } finally { resources.dispose(); }
});

it("material support > measures the reference custom-shader fallback with real ray hits", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.z = 0.25;
    const custom = new SlangMaterial({ file: "not-compiled.slang" });
    const receiver = new Mesh(new PlaneGeometry(2, 2), custom);
    const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.z = 2; scene.add(receiver, lamp);
    const captures: unknown[] = [], pixels: Float32Array[] = [];
    try {
        for (const material of [custom, new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 })]) {
            receiver.material = material; renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance(); const report = renderer.inspectMaterials(scene);
            pixels.push(image.pixels);
            captures.push({ report, pixels: Array.from(image.pixels), samples: image.samples, width: image.width, height: image.height });
        }
        let worst = 0;
        for (let i = 0; i < pixels[0]!.length; i++) worst = Math.max(worst, Math.abs(pixels[0]![i]! - pixels[1]![i]!));
        writeFile(".nova/material-support-captures.json", JSON.stringify({ schema: 1, cases: captures, absoluteLimit: 1e-6, worst }));
        expect(pixels[0]!.every(value => Number.isFinite(value) && value > 0)).toBe(true); expect(worst < 1e-6).toBe(true);
        expect(renderer.inspectMaterials(scene).materials[0]!.rayHit).toBe("builtin"); expect(renderer.mode).toBe("reference");
    } finally { renderer.dispose(); }
});
