import { BufferAttribute, DataTexture, DoubleSide, DirectionalLight, MeshBasicMaterial, MeshPhysicalMaterial, PlaneGeometry, Color, GLTFLoader, Mesh, PerspectiveCamera, Renderer, Scene, SkinnedMesh, reloadAsset, VirtualGeometry, VirtualMesh } from "nova";
import { readFile, writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

// Numeric, project-local input: no image, third-party asset or prebuilt mesh.
const cases = ["rgb", "rgba8", "rgba16", "zero", "morph", "skin", "plain", "mixed", "bad", "legacySkin", "legacyMorph", "gradientSkin"] as const;
type Case = typeof cases[number];
async function fixture(kind: Case, coverage?: { id: string; mode: "MASK" | "BLEND" | "OPAQUE"; alpha: number | "gradient" }) {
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
    if (coverage) {
        const rgba = new Float32Array(attribute([0,1,0,0]));
        for (let i = 0; i < 4; i++) rgba[i * 4 + 3] = coverage.alpha === "gradient" ? (i === 1 || i === 2 ? 1 : 0) : coverage.alpha;
        attributes.COLOR_0 = add(rgba, 4);
    } else if (kind === "rgba8" || kind === "bad") attributes.COLOR_0 = add(new Uint8Array(attribute([64,128,255,0])), 4, kind !== "bad");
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
    const stem = coverage ? `coverage128-${coverage.id}` : `color125-${kind}`;
    const model = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0,1] }], nodes: [{ mesh: 0, skin: skinned ? 0 : undefined }, { name: "joint", translation: [0,0,0.25] }],
        meshes: [{ name: "probe", primitives, weights: morph ? [1] : undefined }], skins: skinned ? [{ joints: [1] }] : undefined,
        materials: [{ doubleSided: true, alphaMode: coverage?.mode, extensions: { KHR_materials_unlit: {} } }], extensionsUsed: ["KHR_materials_unlit"],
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

it("vertex coverage > combines imported alpha with depth, texture, deformation and virtual pages", async () => {
    const camera = new PerspectiveCamera(60, 1, 0.01, 20); camera.position.z = 2;
    const rows: object[] = [], failures: string[] = [];
    for (const id of ["opaque", "mask", "equal", "skin", "morph", "virtual", "gradient", "virtualGradient", "map", "blendZero", "blendOne", "blendHalf"] as const) {
        const blend = id.startsWith("blend"), gradient = id === "gradient" || id === "virtualGradient";
        const alpha = gradient ? "gradient" : id === "blendOne" ? 1 : ["equal", "map", "blendHalf"].includes(id) ? 0.5 : 0;
        const { meshes, result } = await fixture(id === "skin" || id === "morph" ? id : "rgb", { id, alpha, mode: blend ? "BLEND" : id === "opaque" ? "OPAQUE" : "MASK" });
        const mesh = meshes[0]!, scene = new Scene(); scene.background = new Color(0,0,0);
        const mat = mesh.material as MeshBasicMaterial;
        if (id === "map") {
            mat.map = new DataTexture(new Float32Array([1,1,1,0.75]), 1, 1, "rgba32f");
            mat.opacity = 0.75; mat.needsUpdate = true;
        }
        const geo = id.startsWith("virtual") ? VirtualGeometry.bakeMeshes(`.nova/vg/coverage128-${id}.nvg`, [mesh.geometry]) : null;
        const back = new Mesh(new PlaneGeometry(6,6), new MeshBasicMaterial({ color: 0xff0000 })); back.position.z = -1;
        scene.add(back, geo ? new VirtualMesh(geo, 0, mat) : result.scene);
        const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
        try {
            renderer.antialiasing = "none"; renderer.autoExposure = false;
            renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.radianceCache.enabled = renderer.rayTracedGi = false;
            renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
            renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 8;
            result.animator?.update(0);
            for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
                // Stochastic ray acceptance is not an exact half blend at eight samples.
                if (mode === "reference" && id === "blendHalf") continue;
                renderer.mode = mode; renderer.render(scene, camera);
                const rgb = await linearSceneRgb(renderer);
                let error = 0;
                for (let pixel = 0; pixel < 256; ++pixel) {
                    const x = pixel % 16;
                    const green = gradient ? Number(x >= 8) : id === "blendHalf" ? 0.5 : Number(["opaque", "equal", "blendOne"].includes(id));
                    error = Math.max(error, Math.abs(rgb[3*pixel]! - (1-green)), Math.abs(rgb[3*pixel+1]! - green), Math.abs(rgb[3*pixel+2]!));
                }
                rows.push({ id, mode, error, left: rgb.slice(0,3), right: rgb.slice(45,48) });
                if (rgb.length !== 768 || !(error <= 0.0005)) failures.push(`${id}:${mode}`);
                writeFile(".nova/coverage128.json", JSON.stringify({ rows, failures }));
            }
        } finally {
            renderer.dispose(); geo?.dispose();
            if (mesh instanceof SkinnedMesh) mesh.deformedGeometry.dispose();
            result.animator?.dispose(); result.skeleton?.dispose();
        }
    }
    expect(failures).toEqual([]);
});

it("vertex coverage > opt-in alpha controls raster and ray shadows independently of RGB", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
        const values: number[] = [];
        for (const enabled of [false, true]) {
            const renderer = new Renderer({ width: 8, height: 8, present: false }); renderer.mode = mode; renderer.autoExposure = false;
            renderer.caustics.enabled = renderer.gi.enabled = renderer.ao.enabled = false;
            renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
            const scene = new Scene(); scene.background = new Color(0,0,0);
            const camera = new PerspectiveCamera(0.001,1,0.001,10); camera.position.z = 1;
            const target = new Mesh(new PlaneGeometry(2,2), new MeshPhysicalMaterial({color:0xffffff,specularIntensity:0})); target.receiveShadow = true;
            const geometry = new PlaneGeometry(0.4,0.4);
            geometry.setAttribute("color", new BufferAttribute(new Float32Array(geometry.vertexCount * 4),4));
            const mat = new MeshPhysicalMaterial({ alphaTest: 0.5, color: 0, specularIntensity: 0, vertexAlpha: enabled });
            const caster = new Mesh(geometry, mat.clone()); caster.position.set(0.5,0,0.5); caster.castShadow = true;
            const sun = new DirectionalLight(0xffffff,4*Math.PI); sun.position.set(1,0,1); sun.angularSize = 0; sun.castShadow = true; sun.shadow.mapSize.set(512,512); sun.shadow.contactLength = 0; sun.shadow.distance = 8;
            scene.add(target,caster,sun);
            try {
                renderer.render(scene,camera);
                values.push((await linearSceneRgb(renderer))[3 * (4*8+4)]!);
            } finally { renderer.dispose(); }
        }
        if (!(values[0]! <= 0.01 && values[1]! >= 0.1)) failures.push(mode);
        rows.push({ mode, values });
        writeFile(".nova/coverage128-shadow.json",JSON.stringify({rows,failures}));
    }
    expect(failures).toEqual([]);
});

it("vertex coverage > rejects clipped candidates behind the camera in mirror rays", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
        for (const clipped of [false,true]) {
            const renderer = new Renderer({ width: 16, height: 16, present: false });
            renderer.mode = mode; renderer.autoExposure = false; renderer.caustics.enabled = false;
            renderer.antialiasing = "none"; renderer.rayTracedReflections = true;
            renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 1;
            renderer.reference.spp = renderer.reference.samplesPerFrame = 8;
            const scene = new Scene(); scene.background = new Color(0,0,0);
            const camera = new PerspectiveCamera(20,1,0.001,100); camera.position.z = 1;
            const mirror = new Mesh(new PlaneGeometry(4,4), new MeshPhysicalMaterial({ color: 0xffffff, metalness: 1, roughness: 0 }));
            const g = new PlaneGeometry(40,40);
            g.setAttribute("color", new BufferAttribute(new Float32Array(g.vertexCount * 4),4));
            const near = new Mesh(g, new MeshBasicMaterial({ side: DoubleSide, color: 0x00ff00, vertexAlpha: clipped, alphaTest: 0.5 }));
            const far = new Mesh(g, new MeshBasicMaterial({ side: DoubleSide, color: 0xff0000 }));
            near.position.z = 2; far.position.z = 3; scene.add(mirror,near,far);
            try {
                renderer.render(scene,camera);
                const center = 3 * (8*16+8), rgb = (await linearSceneRgb(renderer)).slice(center,center+3);
                if (!(rgb[clipped ? 0 : 1]! > 0.5 && rgb[clipped ? 1 : 0]! < 0.01)) failures.push(`${mode}:${clipped}`);
                rows.push({mode,clipped,rgb}); writeFile(".nova/coverage128-mirror.json",JSON.stringify({rows,failures}));
            } finally { renderer.dispose(); }
        }
    }
    expect(failures).toEqual([]);
});

it("vertex coverage > reference blend samples both surfaces with half coverage", async () => {
    const { result } = await fixture("rgb", { id: "stochastic", mode: "BLEND", alpha: 0.5 });
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 32;
    const scene = new Scene(), camera = new PerspectiveCamera(20,1,0.001,10); camera.position.z = 1;
    const back = new Mesh(new PlaneGeometry(6,6), new MeshBasicMaterial({ color: 0xff0000 })); back.position.z = -1;
    scene.add(result.scene,back);
    try {
        renderer.render(scene,camera);
        const image = await renderer.reference.readRadiance();
        let sum = 0, error = 0;
        for (let i = 0; i < image.pixels.length; i += 3) {
            sum += image.pixels[i+1]!;
            error = Math.max(error, Math.abs(image.pixels[i]! + image.pixels[i+1]! - 1), Math.abs(image.pixels[i+2]!));
        }
        const mean = sum / 256, tolerance = 5 * Math.sqrt(0.25 / (32 * 256));
        writeFile(".nova/coverage128-stochastic.json", JSON.stringify({mean,error,tolerance}));
        expect(error <= 0.0005 && Math.abs(mean - 0.5) <= tolerance).toBe(true);
    } finally { renderer.dispose(); }
});
