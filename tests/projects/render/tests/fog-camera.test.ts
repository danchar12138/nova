import { AmbientLight, FogPasses, PointLight, RenderFrame, TextureUsage, VolumetricFog, createTexture,
    Color, DirectionalLight, FogVolume, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera,
    PlaneGeometry, PostEffect, Renderer, Scene, type PostContext, type GpuTexture } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("fog camera > shifted, parallel and empty views retain the selected integrator", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    const fog = renderer.fog; fog.enabled = true; fog.density = fog.ambientScale = fog.anisotropy = 0;
    fog.resolution = [16, 16, 256]; fog.near = 0.5; fog.far = 8; fog.referenceSteps = 2048;
    const scene = new Scene(), perspective = new PerspectiveCamera(0.01, 1, 0.01, 12);
    const parallel = new OrthographicCamera(-0.5, 1.5, 0.5, -0.5, 0, 12);
    const slab = fog.add(new FogVolume({ position: [0, 0, 0.5], size: [2, 2, 1], density: 1, edge: 0, color: [0, 0, 0] }));
    scene.background = new Color(0);
    const back = new Mesh(new PlaneGeometry(8, 8), new MeshBasicMaterial({ color: 0xffffff }));
    back.position.z = -2; scene.add(back);
    let effects = 0;
    renderer.effects.add(new class extends PostEffect {
        readonly name = "count-frames";
        apply(_ctx: PostContext, input: GpuTexture): GpuTexture { effects++; return input; }
    }());
    const rows: object[] = [], failures: string[] = [];
    async function check(label: string, camera: OrthographicCamera | PerspectiveCamera, expected: (x: number) => number, frames = 1) {
        renderer.render(scene, camera);
        const image = await linearSceneRgb(renderer);
        const error = Math.max(...image.map((value, i) => Math.abs(value - expected(Math.floor(i / 3) % 16))));
        rows.push({ label, march: fog.reference, frames: fog.referenceFrames, left: image[0], right: image[45], error });
        if (!(error < 0.001) || (fog.reference && fog.referenceFrames !== frames)) failures.push(`${label}:${fog.reference}`);
    }
    const through = (x: number) => x < 12 ? Math.exp(-1) : 1;
    try {
        for (const march of [false, true]) {
            fog.reference = march;
            parallel.position.set(0, 0, 2); parallel.lookAt(0, 0, 0); perspective.position.z = 2;
            slab.position = [0, 0, 0.5]; slab.size = [2, 2, 1]; slab.density = 1;
            back.position.set(0, 0, -2); back.rotation.y = 0;
            await check("perspective", perspective, () => Math.exp(-1));
            await check("asymmetric", parallel, through);
            await check("static", parallel, through, 2);
            parallel.position.x = -0.5; await check("pan", parallel, () => Math.exp(-1));
            parallel.position.x = 0; back.position.z = 1;
            await check("receiver in front", parallel, () => 1);
            back.position.z = -2;
            parallel.near = 1.5; parallel.updateProjectionMatrix();
            await check("near clip", parallel, x => x < 12 ? Math.exp(-0.5) : 1);
            parallel.near = 0; parallel.updateProjectionMatrix();
            parallel.position.set(2, 0, 0); parallel.lookAt(0, 0, 0);
            back.rotation.y = Math.PI / 2; back.position.set(-2, 0, 0);
            slab.position = [0.5, 0, 0]; slab.size = [1, 2, 2];
            await check("rotated", parallel, through);
            // Project the near-axis ray through x = [2,4] across the slab, far outside a centered frustum.
            slab.position = [3, 0, 0.5]; slab.size = [3, 2, 1];
            back.rotation.y = 0; back.position.set(8, 0, -2);
            perspective.projectionMatrix.elements[8] = 2 * perspective.projectionMatrix.elements[0]!;
            await check("shifted perspective", perspective, () => Math.exp(-Math.sqrt(5)));
            perspective.updateProjectionMatrix();
        }
        const sun = new DirectionalLight(0xffffff, Math.PI); sun.position.set(1, 0, 0);
        scene.remove(back); scene.add(sun);
        slab.position = [0, 0, 0.5]; slab.size = [2, 2, 1]; slab.color = [1, 1, 1];
        fog.lightExtinction = false; fog.reference = true;
        parallel.position.set(0, 0, 2); parallel.lookAt(0, 0, 0);
        const sky = (1 - Math.exp(-1)) / 4;
        await check("empty perspective", perspective, () => sky);
        await check("empty static", perspective, () => sky, 2);
        await check("empty asymmetric", parallel, x => x < 12 ? sky : 0);
        scene.add(back); back.position.set(0, 0, -2);
        await check("geometry restored", parallel, x => x < 12 ? sky + Math.exp(-1) : 1);
        scene.remove(back);
        await check("empty again", parallel, x => x < 12 ? sky : 0);
        // Outside the frame, between every scattering point and the sun. No perspective shadow map is available.
        const blocker = new Mesh(new PlaneGeometry(6, 6), new MeshBasicMaterial({ color: 0 }));
        blocker.rotation.y = -Math.PI / 2; blocker.position.x = 3; blocker.castShadow = true; scene.add(blocker);
        for (const march of [false, true]) {
            fog.reference = march; sun.castShadow = true;
            await check("sun blocked", parallel, () => 0);
            sun.castShadow = false;
            await check("sun shadows off", parallel, x => x < 12 ? sky : 0);
        }
        fog.reference = fog.localShadows = fog.rayTracedSun = false;
        scene.remove(blocker);
        await check("map only sky", parallel, x => x < 12 ? sky : 0);
        // A white layer in front of the slab must not be fogged at the depth of the opaque surface behind it.
        const front = new Mesh(new PlaneGeometry(8, 8), new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5 }));
        front.position.z = 1.5; slab.color = [0, 0, 0];
        scene.add(front, back);
        await check("blended foreground", parallel, x => x < 12 ? 0.5 * (1 + Math.exp(-1)) : 1);
        front.position.z = -1;
        await check("blended behind", parallel, through);
        scene.remove(front);
        // Far used to be silently extended to twice the near distance; the requested interval is only 0.25 m.
        fog.near = 1; fog.far = 1.25;
        await check("short volume", parallel, x => x < 12 ? Math.exp(-0.25) : 1);
        // Both integrators must exclude [0, near) even with participating media at the camera.
        slab.enabled = false; fog.density = 1; fog.heightFalloff = 0; fog.albedo = [0, 0, 0];
        for (const march of [false, true]) {
            fog.reference = march;
            back.position.z = -2;
            await check("global clipped perspective", perspective, () => Math.exp(-0.25));
            await check("global clipped parallel", parallel, () => Math.exp(-0.25));
            back.position.z = 1.5;
            await check("before fog starts", perspective, () => 1);
        }
        if (effects !== rows.length) failures.push(`project effect ran ${effects} times`);
        for (const prop of ["localShadowRays", "referenceSteps"] as const) {
            fog[prop] = 32;
            for (const n of [0, 2.5, 8388609, NaN]) {
                let rejected = false;
                try { fog[prop] = n; } catch (error) { rejected = String(error).includes("NV-RENDER-0001"); }
                if (!rejected || fog[prop] !== 32) failures.push(`invalid ${prop}: ${n}`);
            }
        }
        writeFile(".nova/camera138.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});

it("standalone stages > match every default fog pixel with shifted projection, point light, local medium and exposure", async () => {
    const width = 16, height = 16, renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(49, 1, 0.15, 30);
    camera.projectionMatrix.elements[8] = 0.22;
    camera.position.set(0.3, 0, 1);
    const point = new PointLight(0xff9090, 9, 10), ambient = new AmbientLight(0x60b0ff, 0.25);
    point.position.set(-0.8, 0.2, -1);
    scene.background = new Color(0);
    scene.add(point, ambient);
    const frames = new RenderFrame(), fog = new VolumetricFog(), passes = new FogPasses();
    const usage = TextureUsage.Sampled | TextureUsage.CopyDst;
    const black = createTexture({ width, height, format: "rgba32float", usage });
    const sky = createTexture({ width, height, format: "r32float", usage });
    const output = createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.CopySrc });
    try {
        renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = renderer.physicalExposure = false;
        renderer.toneMappingExposure = 1.75;
        renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
        renderer.fog.enabled = true;
        for (const f of [fog, renderer.fog]) {
            f.localShadows = f.rayTracedSun = false;
            f.near = 0.2; f.far = 7; f.density = 0.12; f.resolution = [12, 11, 30];
            f.add(new FogVolume({ shape: "ellipsoid", position: [0, 0, -2], size: [1, 2, 1], density: 1 }));
        }
        black.write(new Float32Array(width * height * 4)); sky.write(new Float32Array(width * height));
        const errors = [];
        for (let frame = 0; frame < 2; frame++) {
            camera.position.x += 0.1;
            renderer.render(scene, camera);
            const reference = await linearSceneRgb(renderer);
            const view = frames.update(camera, { width, height, frame, lights: [point, ambient], exposureScale: renderer.exposureScale });
            const grid = fog.buildVolume(view);
            passes.composite(grid, sky, black, output, view.exposureScale);
            const actual = (await output.readFloats("rgb")).pixels;
            const error = Math.max(...reference.map((v, i) => Math.abs(v - actual[i]!)));
            errors.push({ frame, error, peak: Math.max(...actual), minimum: Math.min(...actual) });
        }
        writeFile(".nova/standalone-match.json", JSON.stringify(errors));
        for (const row of errors) {
            expect(row.peak - row.minimum).toBeGreaterThan(0.02);
            expect(row.error).toBeLessThan(0.0001);
        }
    } finally {
        for (const resource of [renderer, frames, fog, passes, black, sky, output]) resource.dispose();
    }
});
