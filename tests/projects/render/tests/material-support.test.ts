import { linearSceneRgb } from "./linear-scene-rgb";
import {
    Color, DataTexture, Group, InstancedMesh, Material, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
    MaterialXLoader, OpenPBRMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SlangMaterial,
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
    expect(report.primary).toEqual({ raster: "custom-forward", hybrid: "custom-forward", pt: "custom-forward", reference: "unsupported" });
    expect(report.rayHit).toBe("unsupported"); expect(codes(material)).toEqual(["forward-only"]);
    const mesh = new Mesh(new PlaneGeometry(1, 1), material);
    expect(mesh.traced).toBe(false);
    mesh.traced = false;
    const copy = mesh.clone(); copy.material = new MeshStandardMaterial();
    expect(copy.traced).toBe(false);
    copy.traced = undefined;
    expect(copy.traced).toBe(true);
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
        const floats = new Float32Array(MATERIAL_FLOATS); resources.packMaterial(material, floats, new Uint32Array(floats.buffer), 0);
        return Array.from(new Uint32Array(floats.buffer));
    };
    try {
        expect(() => pack(new Material())).toThrow("no built-in GPU encoding");
        expect(() => pack(new SlangMaterial({ file: "graphics-variant.slang",
            raySurface: { module: "probeEmission", entry: "probeEmit" } }))).toThrow("rayPrograms tag");
        const material = new MeshPhysicalMaterial({ clearcoat: 1 });
        const initial = pack(material); material.dispersion = 1; material.clearcoatNormalMap = texture();
        const packed = pack(material);
        expect(packed[83]).toBe(0x3f800000); packed[83] = initial[83]!;
        expect(packed[126]! > 0).toBe(true); expect(packed[127]).toBe(0x3f800000);
        packed[126] = initial[126]!; packed[127] = initial[127]!; expect(packed).toEqual(initial);
        const packWithoutMap = pack(material); material.anisotropyMap = texture(); const mapped = pack(material);
        expect(mapped[87]! > 0).toBe(true); mapped[87] = 0; expect(mapped).toEqual(packWithoutMap);
        material.normalMap = texture(); const normal = pack(material); material.normalScale.y = 5; const independent = pack(material);
        expect(independent[18] === normal[18]).toBe(false); independent[18] = normal[18]; expect(independent).toEqual(normal);
        material.roughnessMap = texture(); material.metalnessMap = texture(); const shared = pack(material);
        material.metalnessMap = texture(); const separate = pack(material);
        expect(separate[19] === shared[19]).toBe(false); separate[19] = shared[19]; expect(separate).toEqual(shared);
        expect(codes(material).length).toBe(1);
    } finally { resources.dispose(); }
});

it("material support > compares a project ray surface with equivalent explicit emission, never a fallback", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.z = 0.25;
    const custom = new SlangMaterial({ file: "graphics-variant.slang",
        raySurface: { module: "probeEmission", entry: "probeEmit", params: [0.25, 0.5, 1, 1] } });
    const receiver = new Mesh(new PlaneGeometry(2, 2), new SlangMaterial({ file: "forward-only.slang" }));
    scene.add(receiver);
    const captures: unknown[] = [], pixels: Float32Array[] = [];
    try {
        expect(() => renderer.render(scene, camera)).toThrow("raySurface for forward-only.slang");
        expect(receiver.traced).toBe(false);
        for (const material of [custom, new MeshBasicMaterial({ color: new Color(0.25, 0.5, 1) })]) {
            receiver.material = material; renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance(); const report = renderer.inspectMaterials(scene);
            pixels.push(image.pixels);
            captures.push({ report, pixels: Array.from(image.pixels), samples: image.samples, width: image.width, height: image.height });
        }
        let worst = 0;
        for (let i = 0; i < pixels[0]!.length; i++) worst = Math.max(worst, Math.abs(pixels[0]![i]! - pixels[1]![i]!));
        writeFile(".nova/material-support-captures.json", JSON.stringify({ schema: 1, cases: captures, absoluteLimit: 1e-6, worst }));
        expect(pixels[0]!.every((value, i) => value === [0.25, 0.5, 1][i % 3])).toBe(true); expect(worst < 1e-6).toBe(true);
        expect(renderer.inspectMaterials(scene).materials[0]!.rayHit).toBe("builtin"); expect(renderer.mode).toBe("reference");
    } finally { renderer.dispose(); }
});

it("material support > anisotropy texture rotates the highlight and modulates its strength", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(0.01, 1, 0.01, 10);
    scene.background = new Color(0, 0, 0); camera.position.z = 1;
    const material = new MeshPhysicalMaterial({ roughness: 0.45, metalness: 1, color: 0xffffff });
    const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.set(0.8, 0, 2);
    scene.add(new Mesh(new PlaneGeometry(4, 4), material), lamp);
    const rows: object[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
        async function measure(strength: number, rotation: number, blue?: number): Promise<number> {
            const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
            try {
                renderer.mode = mode; renderer.antialiasing = "none"; renderer.autoExposure = false;
                renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.radianceCache.enabled = renderer.rayTracedGi = false;
                renderer.reference.maxRadiance = renderer.reference.maxBounces = 0;
                renderer.reference.spp = renderer.reference.samplesPerFrame = 4;
                material.anisotropy = strength; material.anisotropyRotation = rotation;
                material.anisotropyMap = blue === undefined ? null : new DataTexture(new Float32Array([1, 1, blue, 1]), 1, 1, "rgba32f");
                renderer.render(scene, camera);
                const rgb = await linearSceneRgb(renderer);
                return rgb.reduce((a, b) => a + b, 0) / rgb.length;
            } finally { renderer.dispose(); }
        }
        const base = await measure(0.8, 0), rotated = await measure(0.8, Math.PI / 2), isotropic = await measure(0, 0);
        const mapped = await measure(1, Math.PI / 4, 0.8), masked = await measure(1, Math.PI / 4, 0);
        rows.push({ mode, base, rotated, isotropic, mapped, masked });
        writeFile(".nova/anisotropy.json", JSON.stringify(rows));
        expect(Math.abs(base - rotated) > 0.05).toBe(true);
        expect(Math.abs(mapped - rotated)).toBeLessThan(0.001);
        expect(Math.abs(masked - isotropic)).toBeLessThan(0.001);
    }
});

it("material support > rejects ineffective settings and conflicting layouts before GPU submission", () => {
    for (const key of ["alphaMap", "flatShading", "envMapIntensity", "depthTest", "depthWrite", "layerMap", "sheenMap"])
        expect(() => new MeshPhysicalMaterial().setValues({ [key]: true })).toThrow(key);
    expect(() => new OpenPBRMaterial().setValues({ coatColor: 0 })).toThrow("coatColor");
    expect(new SlangMaterial({ file: "custom.slang", depthWrite: false }).clone().depthWrite).toBe(false);
    const resources = new GpuSceneResources(), data = new Float32Array(MATERIAL_FLOATS);
    const m = new OpenPBRMaterial({ geometryOpacity: 0.25, opacity: 0.5 });
    const pack = () => resources.packMaterial(m, data, new Uint32Array(data.buffer), 0);
    try {
        pack(); expect(data[3]).toBe(0.125);
        m.metalRoughnessMap = texture(); m.specularRoughnessMap = texture();
        expect(pack).toThrow("metalRoughnessMap");
    } finally { resources.dispose(); }
});

it("material support > MaterialX BC7 red scalars keep separate UVs across raster, forward and ray hits", async () => {
    const bytes = new Uint8Array(54 + 256 * 256 * 3), header = new DataView(bytes.buffer);
    bytes.set([66, 77]);
    for (const [offset, value] of [[2, bytes.length], [10, 54], [14, 40], [18, 256], [22, 256]] as const)
        header.setUint32(offset, value, true);
    header.setUint16(26, 1, true); header.setUint16(28, 24, true);
    for (let i = 0; i < 256 * 256; ++i) bytes.set(i % 256 < 128 ? [0, 0, 255] : [255, 255, 0], 54 + i * 3);
    writeFile(".nova/mx.bmp", bytes);
    const image = (name: string, u: number) => `<tiledimage name="${name}"><input name="file" value=".nova/mx.bmp"/><input name="uvoffset" value="${u},0"/></tiledimage>`;
    const doc = new MaterialXLoader().parse(`<materialx>${image("r", -0.25)}${image("m", 0.25)}
        <multiply name="half"><input name="in1" nodename="r"/><input name="in2" value="0.5"/></multiply>
        <open_pbr_surface name="surface"><input name="specular_roughness" nodename="half"/><input name="base_metalness" nodename="m"/></open_pbr_surface>
    </materialx>`);
    const imported = doc.materials.get("surface")!;
    expect(imported.specularRoughnessMap!.format).toBe("bc7");
    expect(imported.baseMetalnessMap!.mipLevels).toBe(9);
    expect(imported.specularRoughnessMap!.offset).toEqual([-0.25, 0]);
    expect(imported.baseMetalnessMap!.offset).toEqual([0.25, 0]);
    const scene = new Scene(), camera = new PerspectiveCamera(0.01, 1, 0.01, 10);
    scene.background = new Color(0, 0, 0); camera.position.z = 1;
    const mesh = new Mesh(new PlaneGeometry(4, 4), imported);
    const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.set(0.8, 0, 2);
    scene.add(mesh, lamp);
    const rows: object[] = [];
    for (const path of ["raster", "forward", "hybrid", "pt", "reference"] as const) {
        const capture = async (material: OpenPBRMaterial) => {
            const r = new Renderer({ width: 16, height: 16, upscaler: "off", present: false });
            try {
                r.mode = path === "forward" ? "raster" : path;
                r.antialiasing = "none"; r.autoExposure = false;
                r.gi.enabled = r.ao.enabled = r.caustics.enabled = r.radianceCache.enabled = r.rayTracedGi = false;
                r.reference.maxRadiance = r.reference.maxBounces = 0;
                r.reference.spp = r.reference.samplesPerFrame = 4;
                material.transparent = path === "forward"; mesh.material = material;
                r.render(scene, camera);
                return await linearSceneRgb(r);
            } finally { r.dispose(); }
        };
        const expected = await capture(new OpenPBRMaterial({ specularRoughness: 0.5, baseMetalness: 0 }));
        const wrong = await capture(new OpenPBRMaterial({ specularRoughness: 0.5, baseMetalness: 1 }));
        const actual = await capture(imported);
        const error = (rgb: number[]) => Math.max(...rgb.map((x, i) => Math.abs(x - expected[i]!)));
        rows.push({ path, worst: error(actual), control: error(wrong) });
        writeFile(".nova/materialx.json", JSON.stringify(rows));
        expect(error(wrong) > 0.01).toBe(true);
        expect(error(actual)).toBeLessThan(0.002);
    }
});


it("material support > forward transmission uses the sampled red channel, not just the factor", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(20, 1, 0.01, 10);
    scene.background = new Color(0, 0, 0); camera.position.z = 1;
    const geometry = new PlaneGeometry(2, 2);
    const glass = new Mesh(geometry, new MeshPhysicalMaterial());
    const behind = new Mesh(geometry, new MeshBasicMaterial({ color: new Color(0.25, 0.5, 1) }));
    behind.position.z = -0.5; scene.add(glass, behind);
    const renderer = new Renderer({ width: 32, height: 32, upscaler: "off", present: false });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.rayTracedReflections = false;
    try {
        const render = async (factor: number, red?: number) => {
            const transmissionMap = red === undefined ? null : new DataTexture(new Float32Array([red, 1, 0, 1]), 1, 1, "rgba32f");
            glass.material = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0, specularIntensity: 0, transmission: factor, transmissionMap });
            renderer.render(scene, camera);
            return await linearSceneRgb(renderer);
        };
        const reference = await render(0.25), unmodulated = await render(1), mapped = await render(1, 0.25);
        const difference = (rgb: number[]) => Math.max(...rgb.map((value, i) => Math.abs(value - reference[i]!)));
        expect(difference(unmodulated) > 0.4).toBe(true);
        expect(difference(mapped)).toBeLessThan(0.002);
    } finally { renderer.dispose(); }
});
