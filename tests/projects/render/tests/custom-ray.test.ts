import { Color, DoubleSide, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SlangMaterial, inspectMaterialSupport, rayPrograms } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

const file = "graphics-variant.slang";
const emit = { module: "probeEmission", entry: "probeEmit" };
const diffuse = { module: "probeDiffuse", entry: "probeReflectance" };
function project(binding: typeof emit, params: [number, number, number, number]): SlangMaterial {
    const options = { file, defines: ["LEVEL=9"], raySurface: { ...binding, params } };
    return new SlangMaterial(options);
}
function setup() {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = 16; renderer.reference.samplesPerFrame = 4;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(20, 1, 0.0001, 100); camera.position.z = 1;
    return { renderer, scene, camera };
}

it("custom ray > dispatches two project modules, edits numeric inputs and removes variants", async () => {
    const { renderer, scene, camera } = setup();
    const a = project(emit, [2, 4, 8, 0.5]), b = project(diffuse, [0.125, 0.25, 0.5, 0]);
    const plane = new Mesh(new PlaneGeometry(2, 2), a), other = new Mesh(plane.geometry, b);
    other.position.x = 5; scene.add(plane, other);
    const cases: unknown[] = [];
    async function check(name: string, rgb: number[], left = 1, samples = 4) {
        renderer.render(scene, camera); const image = await renderer.reference.readRadiance();
        let worst = 0;
        for (let i = 0; i < image.pixels.length; i++) {
            const expected = rgb[i % 3]! * (i % 48 < 24 ? left : 1);
            worst = Math.max(worst, Math.abs(image.pixels[i]! - expected));
        }
        cases.push({ name, rgb, left, worst, pixels: Array.from(image.pixels), samples: image.samples });
        writeFile(".nova/custom-ray-primary.json", JSON.stringify(cases));
        expect(worst < 2e-5).toBe(true); expect(image.samples).toBe(samples);
    }
    try {
        await check("split", [2, 4, 8], 0.5); await check("stable", [2, 4, 8], 0.5, 8);
        expect(inspectMaterialSupport(a).primary.reference).toBe("custom-ray-surface");
        a.setRayParams([8, 1, 2, 0.25]); await check("edit", [8, 1, 2], 0.25);
        plane.material = project(emit, [1, 3, 5, 1]); other.material = a;
        await check("shared program distinct data", [1, 3, 5]);
        plane.material = b; camera.fov = 0.001; camera.updateProjectionMatrix();
        const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.z = 2; scene.add(lamp);
        await check("diffuse", [0.125, 0.25, 0.5]);
        other.visible = false; await check("remove program", [0.125, 0.25, 0.5]);
        plane.material = new SlangMaterial({ file });
        expect(inspectMaterialSupport(plane.material).rayHit).toBe("unsupported");
        expect(() => renderer.render(scene, camera)).toThrow("reference requires SlangMaterial.raySurface");
        plane.material = a;
        expect(plane.traced).toBe(true);
    } finally { renderer.dispose(); }
});

it("custom ray > sees an off-camera project emitter through a metal bounce", async () => {
    const { renderer, scene, camera } = setup();
    const mirror = new Mesh(new PlaneGeometry(4, 4), new MeshPhysicalMaterial({ color: 0xffffff, metalness: 1, roughness: 0 }));
    const source = new Mesh(new PlaneGeometry(40, 40), project(emit, [1, 2, 4, 1]));
    source.position.z = 2; source.material.side = DoubleSide; scene.add(mirror, source);
    const cases: unknown[] = [];
    try {
        for (const depth of [0, 1]) {
            renderer.reference.maxBounces = depth; renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance(); let worst = 0;
            for (let i = 0; i < image.pixels.length; i++) worst = Math.max(worst, Math.abs(image.pixels[i]! - depth * 2 ** (i % 3)));
            cases.push({ depth, worst, pixels: Array.from(image.pixels) });
            writeFile(".nova/custom-ray-mirror.json", JSON.stringify(cases));
            expect(worst < (depth ? 0.01 : 1e-6)).toBe(true);
        }
    } finally { renderer.dispose(); }
});

it("custom ray > rejects invalid names, ambiguous dispatch and non-float parameters", () => {
    let rejected = 0;
    function reject(run: () => void) {
        try { run(); } catch (e) { if ((e as { code: string }).code === "NV-RENDER-0001") rejected++; }
    }
    const a = project(emit, [1, 2, 3, 4]);
    reject(() => project({ ...emit, module: "a; import b" }, [0, 0, 0, 0]));
    reject(() => project({ ...emit, entry: "f()" }, [0, 0, 0, 0]));
    reject(() => a.setRayParams([1e40, 2, 3, 4]));
    reject(() => new SlangMaterial({ file }).setRayParams([1, 2, 3, 4]));
    const b = project(diffuse, [0.125, 0.25, 0.5, 0]);
    expect(rayPrograms([a, b, a]).defines).toEqual(rayPrograms([b, a]).defines);
    expect(rayPrograms([a, b, a]).tags.size).toBe(2);
    expect(rayPrograms([new SlangMaterial({ file })]).defines).toEqual([]);
    const clone = a.clone(); clone.setRayParams([0, 0, 0, 0]);
    expect(a.raySurface!.params[0]).toBe(1); expect(clone.raySurface!.params[0]).toBe(0);
    const { renderer, scene, camera } = setup();
    try {
        const geo = new PlaneGeometry(2, 2);
        scene.add(new Mesh(geo, a), new Mesh(geo, project({ ...emit, module: "another" }, [1, 2, 3, 4])));
        reject(() => renderer.render(scene, camera));
        expect(rejected).toBe(5);
    } finally { renderer.dispose(); }
});

it("custom ray > project emission reaches playable mirrors without a forward draw", async () => {
    const cases: unknown[] = [];
    for (const mode of ["raster", "hybrid", "pt"] as const) {
        const { renderer, scene, camera } = setup();
        renderer.mode = mode; renderer.antialiasing = "none"; renderer.rayTracedReflections = true;
        const mirror = new Mesh(new PlaneGeometry(4, 4), new MeshPhysicalMaterial({ color: 0xffffff, metalness: 1, roughness: 0 }));
        const source = new Mesh(new PlaneGeometry(40, 40), project(emit, [1, 2, 4, 1]));
        source.rayOnly = true; source.position.z = 2; source.material.side = DoubleSide; scene.add(mirror, source);
        // A forward-only surface between the mirror and the emitter must not become a white blocker.
        const blocker = new Mesh(source.geometry, new SlangMaterial({ file }));
        blocker.position.z = 1.5; blocker.material.side = DoubleSide; scene.add(blocker);
        try {
            expect(blocker.traced).toBe(false);
            async function sample(reflections: boolean) {
                renderer.rayTracedReflections = reflections;
                renderer.render(scene, camera);
                const image = await renderer.sceneColor.read(), view = new DataView(image.data);
                expect(image.format).toBe("RGBA16_FLOAT");
                expect(renderer.graphicsSnapshot()?.rayTracedReflections).toBe(reflections);
                return [0, 2, 4].map(c => view.getUint16(8 * image.rowPitch + 64 + c, true));
            }
            if (mode === "raster") {
                // Same scene, same renderer. Only the RT dispatch changes, not the SSR variant.
                renderer.ssr.enabled = renderer.gi.enabled = renderer.rayTracedShadows = false;
                expect(await sample(false)).toEqual([0, 0, 0]);
            }
            const channels = await sample(true);
            if (mode === "raster") expect(await sample(false)).toEqual([0, 0, 0]);
            cases.push({ mode, channels }); writeFile(".nova/custom-ray-playable.json", JSON.stringify(cases));
            // Half-float exponents are one step apart for the emitter's 1:2:4 spectrum.
            expect(channels[0]! > 0x3800 && channels[2]! < 0x4900).toBe(true);
            expect(Math.abs(channels[1]! - channels[0]! - 1024) < 32 && Math.abs(channels[2]! - channels[1]! - 1024) < 32).toBe(true);
            blocker.traced = true;
            expect(() => renderer.render(scene, camera)).toThrow("traced=true requires SlangMaterial.raySurface");
            blocker.traced = false; blocker.rayOnly = true;
            expect(() => renderer.render(scene, camera)).toThrow("rayOnly requires SlangMaterial.raySurface");
        } finally { renderer.dispose(); }
    }
});
