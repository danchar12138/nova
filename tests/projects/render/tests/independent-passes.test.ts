import {
    AmbientLight, DepthRaster, DirectionalLight, DirectionalShadowMaps, FogPasses, GpuSceneResources, LinearDepth, Mesh,
    MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, RenderFrame, Texture, TextureUsage,
    VolumetricFog, createComputePipeline, createTexture, fitShadowCascades,
} from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

const sample = TextureUsage.Sampled | TextureUsage.CopyDst;
const storage = TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.CopySrc;

it("standalone stages > replace the medium and integrated light, preserve sky, alpha and caller targets", async () => {
    const passes = new FogPasses();
    const volume = createTexture({ width: 1, height: 1, depth: 8, format: "rgba32float", usage: sample | TextureUsage.Storage });
    const target = createTexture({ width: 1, height: 1, depth: 8, format: "rgba32float", usage: storage });
    const input = createTexture({ width: 4, height: 1, format: "rgba32float", usage: sample });
    const depth = createTexture({ width: 4, height: 1, format: "r32float", usage: sample });
    const output = createTexture({ width: 4, height: 1, format: "rgba32float", usage: storage });
    try {
        const view = { perspective: true, focal: [1, 1] as const };
        const medium = { volume, near: 1, far: 4 };
        input.write(new Float32Array(Array(4).fill([1, 0, 0, 0.75]).flat()));
        depth.write(new Float32Array([0, 0.5, 2, 4]));
        volume.write(new Float32Array(Array(8).fill([0, 0.25, 0, 0.5]).flat()));
        const integrated = passes.integrate(medium, view, target);
        expect(integrated.volume === target).toBe(true);
        passes.composite(integrated, depth, input, output, 2, false);
        const values = (await output.readFloats()).pixels;
        for (const [i, length] of [0, 0, 1, 3].entries()) {
            const t = Math.exp(-0.5 * length);
            expect(values[4 * i]).toBeCloseTo(t, 5);
            expect(values[4 * i + 1]).toBeCloseTo(1 - t, 5);
            expect(values[4 * i + 3]).toBe(0.75);
        }
        // Replace integration entirely with a caller-authored table. Sky takes the final slice.
        volume.write(new Float32Array(Array(8).fill([0, 0, 0.25, 0.5]).flat()));
        passes.composite(medium, depth, input, output);
        const replaced = (await output.readFloats()).pixels;
        expect(Array.from(replaced.slice(0, 8))).toEqual([0.5, 0, 0.25, 0.75, 1, 0, 0, 0.75]);
        expect(() => passes.integrate(medium, view, volume)).toThrow("NV-RENDER-0001");
        expect(() => passes.integrate({ ...medium, near: 4 }, view)).toThrow("NV-RENDER-0001");
        expect(() => passes.integrate(medium, { ...view, perspective: false })).toThrow("NV-RENDER-0001");
        expect(() => passes.composite(integrated, depth, output, output)).toThrow("NV-RENDER-0001");
        expect(() => passes.composite(integrated, input, input, output)).toThrow("NV-RENDER-0001");
        expect(() => passes.composite(integrated, depth, input, output, NaN)).toThrow("NV-RENDER-0001");
        expect(Array.from((await output.readFloats()).pixels)).toEqual(Array.from(replaced));
        writeFile(".nova/independent-fog.json", JSON.stringify({ integrated: Array.from(values), replaced: Array.from(replaced) }));
    } finally {
        passes.dispose();
        for (const t of [target, volume, input, depth, output]) { expect(t.disposed).toBe(false); t.dispose(); }
    }
});

it("standalone stages > project shader edits injected light before integration and history reuse", async () => {
    const frames = new RenderFrame(), fog = new VolumetricFog(), passes = new FogPasses();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 10);
    const edit = createComputePipeline({ file: "fog-edit.slang", entry: "main" });
    const edited = createTexture({ width: 3, height: 3, depth: 16, format: "rgba16float", usage: storage });
    const color = createTexture({ width: 1, height: 1, format: "rgba32float", usage: sample });
    const depth = createTexture({ width: 1, height: 1, format: "r32float", usage: sample });
    const output = createTexture({ width: 1, height: 1, format: "rgba32float", usage: storage });
    const light = new AmbientLight(0xff0000, Math.PI);
    const viewAt = (frame: number) => frames.update(camera, { width: 1, height: 1, frame, lights: [light] });
    try {
        const view = viewAt(0);
        fog.resolution = [3, 3, 16]; fog.near = 0.5; fog.far = 4; fog.density = 0.5; fog.heightFalloff = 0;
        color.write(new Float32Array([0, 0, 1, 1])); depth.write(new Float32Array([4]));
        expect(() => fog.inject(view)).toThrow("NV-RENDER-");
        fog.localShadows = fog.rayTracedSun = false;
        const injected = fog.inject(view);
        expect(fog.currentWeight).toBe(1);
        edit.dispatchThreads({ medium: injected.volume, edited: edited.uav, size: fog.resolution }, fog.resolution);
        const grid = passes.integrate({ ...injected, volume: edited }, view);
        passes.composite(grid, depth, color, output);
        const changed = (await output.readFloats()).pixels, t = Math.exp(-1.5);
        expect(changed[0]).toBe(0); expect(changed[1]).toBeCloseTo(1 - t, 2); expect(changed[2]).toBeCloseTo(t, 2);
        const next = viewAt(1);
        const original = fog.buildVolume(next);
        expect(fog.currentWeight).toBeCloseTo(0.1, 5);
        passes.composite(original, depth, color, output);
        const restored = (await output.readFloats()).pixels;
        expect(restored[0]).toBeCloseTo(1 - t, 2); expect(restored[1]).toBe(0); expect(restored[2]).toBeCloseTo(t, 2);
        fog.reset(); expect(fog.currentWeight).toBe(null);
        const third = viewAt(2);
        fog.inject(third); expect(fog.currentWeight).toBe(1);
        writeFile(".nova/independent-edit.json", JSON.stringify({ changed: Array.from(changed), restored: Array.from(restored) }));
    } finally {
        for (const resource of [frames, fog, passes, edit, edited, color, depth, output]) resource.dispose();
    }
});

it("standalone stages > material cutout changes depth, cascade and fog without rebuilding geometry", async () => {
    const frames = new RenderFrame(), raster = new DepthRaster(), linear = new LinearDepth(), resources = new GpuSceneResources();
    const maps = new DirectionalShadowMaps(), fog = new VolumetricFog(), passes = new FogPasses();
    const camera = new PerspectiveCamera(10, 1, 0.1, 10), sun = new DirectionalLight(0xffffff, 4 * Math.PI);
    sun.position.set(0, 0, 1); camera.updateMatrixWorld();
    const map = createTexture({ width: 1, height: 1, format: "rgba8unorm", usage: sample });
    const depthUsage = TextureUsage.DepthStencil | TextureUsage.Sampled | TextureUsage.CopySrc;
    const depth = createTexture({ width: 9, height: 9, format: "depth32float", usage: depthUsage });
    const shadow = createTexture({ width: 64, height: 64, format: "depth32float", usage: depthUsage });
    const meters = createTexture({ width: 9, height: 9, format: "r32float", usage: storage });
    const color = createTexture({ width: 9, height: 9, format: "rgba32float", usage: sample });
    const output = createTexture({ width: 9, height: 9, format: "rgba32float", usage: storage });
    const material = new MeshBasicMaterial({ map: Texture.fromGpu(map), alphaTest: 0.5 });
    const caster = new Mesh(new PlaneGeometry(4, 4), material); caster.position.z = -2;
    const receiver = new Mesh(caster.geometry, new MeshBasicMaterial()); receiver.position.z = -5;
    try {
        const batch = resources.uploadMeshes([receiver, caster]);
        expect(batch.materials.sampledTextures.includes(map)).toBe(true);
        const [pass] = maps.update(fitShadowCascades(camera, sun.getLightDirection(), [8], 64, batch.bounds), { maps: [shadow] });
        const casters = { ...batch, count: 1, first: 1 };
        fog.rayTracedSun = fog.localShadows = fog.lightExtinction = false;
        fog.heightFalloff = fog.anisotropy = 0; fog.density = 0.5; fog.near = 0.5; fog.far = 5;
        fog.resolution = [9, 9, 256]; fog.temporalWeight = 1;
        color.write(new Float32Array(9 * 9 * 4));
        const rows = [];
        for (const [frame, alpha] of [255, 0, 255].entries()) {
            map.write(new Uint8Array([255, 255, 255, alpha]));
            const view = frames.update(camera, { width: 9, height: 9, frame, lights: [sun], shadow: maps.dataBuffer });
            raster.draw(pass!, casters);
            raster.draw({ depth, clipFromWorld: view.clipFromWorld }, batch, "reverse");
            expect(linear.run(depth, view.frameBuffer, meters) === meters).toBe(true);
            const grid = fog.buildVolume(view);
            passes.composite(grid, meters, color, output);
            const d = (await meters.readFloats()).pixels[40]!, z = (await shadow.readFloats()).pixels[32 * 64 + 32]!;
            const r = (await output.readFloats()).pixels[160]!;
            // Hold the receiver at five meters to isolate shadowing from camera occlusion.
            raster.draw({ depth, clipFromWorld: view.clipFromWorld }, { ...batch, count: 1 }, "reverse");
            passes.composite(grid, linear.run(depth, view.frameBuffer), color, output);
            const behind = (await output.readFloats()).pixels[160]!;
            rows.push({ alpha, d, z, r, behind });
        }
        writeFile(".nova/independent-depth.json", JSON.stringify(rows));
        for (const { alpha, d, z, r, behind } of rows) {
            expect(d).toBeCloseTo(alpha ? 2 : 5, 4);
            expect(z < 1).toBe(!!alpha);
            expect(Math.abs(behind - r)).toBeLessThan(0.035);
            expect(r).toBeCloseTo(1 - Math.exp(-0.5 * (d - 0.5)), 2);
        }
        expect(() => raster.draw(pass!, { ...batch, first: 1 })).toThrow("NV-RENDER-0001");
        expect(() => linear.run(depth, batch.instances)).toThrow("NV-RENDER-0001");
        const ortho = new OrthographicCamera(-1, 1, 1, -1, 0.2, 20);
        const parallel = frames.update(ortho, { frame: 3, width: 9, height: 9 });
        const target = { depth, clipFromWorld: parallel.clipFromWorld };
        raster.draw(target, batch, "reverse");
        expect((await linear.run(depth, parallel.frameBuffer).readFloats()).pixels[40]).toBeCloseTo(2, 4);
        // Replace only MaterialData, keeping both instances and all geometry intact.
        const replacement = new GpuSceneResources();
        try {
            const hole = new MeshBasicMaterial({ opacity: 0, alphaTest: 0.5 });
            const { materials } = replacement.uploadMaterials([receiver.material, hole]);
            raster.draw(target, { ...batch, materials }, "reverse");
            expect((await linear.run(depth, ortho.projectionMatrix).readFloats()).pixels[40]).toBeCloseTo(5, 4);
            raster.draw(target, casters, "reverse", false);
            expect((await linear.run(depth, ortho.projectionMatrix).readFloats()).pixels[40]).toBeCloseTo(2, 4);
        } finally { replacement.dispose(); }
        raster.draw(target, { ...batch, count: 0 }, "reverse");
        expect((await linear.run(depth, parallel.frameBuffer).readFloats()).pixels[40]).toBe(0);
    } finally {
        for (const resource of [maps, fog, passes, frames, raster, linear, resources]) resource.dispose();
        expect(shadow.disposed || map.disposed || meters.disposed).toBe(false);
        for (const image of [depth, shadow, meters, map, color, output]) image.dispose();
    }
});
