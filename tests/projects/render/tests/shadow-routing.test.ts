import { Color, encodePng, nativeService, DirectionalLight, DoubleSide, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SlangMaterial } from "nova";
import { writeFile } from "nova/fs";
import { linearSceneRgb } from "./linear-scene-rgb";
import { expect, it, waitFrames } from "nova/test";

// World-space test: sun at (1,0,1), center of the receiver at the origin.
// At z=1 its shadow ray goes through x=1 while the primary ray stays near x=0.
it("shadow routing > forward draws preserve ray-only and untraced shadows on opaque receivers", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["raster", "hybrid", "pt"] as const) {
        const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
        renderer.mode = mode; renderer.antialiasing = "none"; renderer.autoExposure = false;
        renderer.gi.enabled = false; renderer.ao.enabled = false; renderer.caustics.enabled = false;
        const scene = new Scene(); scene.background = new Color(0, 0, 0);
        const camera = new PerspectiveCamera(36, 1, 0.05, 20); camera.position.z = 3;
        const sun = new DirectionalLight(0xffffff, 4 * Math.PI); sun.position.set(1, 0, 1); sun.castShadow = true;
        sun.shadow.mapSize.set(512, 512); sun.shadow.distance = 10; sun.shadow.contactLength = 0; sun.angularSize = 0;
        const surface = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 });
        const receiver = new Mesh(new PlaneGeometry(3, 3), surface); receiver.receiveShadow = true;
        const blocker = new Mesh(new PlaneGeometry(0.9, 0.9), new MeshPhysicalMaterial({ color: 0, specularIntensity: 0, side: DoubleSide }));
        blocker.position.set(1, 0, 1); blocker.castShadow = true; blocker.rayOnly = true;
        const forward = new Mesh(new PlaneGeometry(0.2, 0.2), new SlangMaterial({ file: "graphics-variant.slang" }));
        forward.position.set(-0.55, 0, 0.25); scene.add(receiver, blocker, sun, forward);
        async function sample(label: string, lit: boolean) {
            renderer.render(scene, camera);
            const image = await renderer.sceneColor.read(), data = new DataView(image.data), values: number[] = [];
            expect(image.format).toBe("RGBA16_FLOAT");
            for (let y = 15; y <= 16; ++y) for (let x = 15; x <= 16; ++x) {
                for (let c = 0; c < 3; c++) values.push(data.getUint16(y * image.rowPitch + 8 * x + 2 * c, true));
            }
            rows.push({ mode, label, values });
            // Linear half floats: bright > 1, dark < 1/16. Reject nonfinite and negative encodings.
            if (!values.every(x => lit ? x > 0x3c00 && x < 0x7c00 : x < 0x2c00)) failures.push(`${mode}:${label}`);
        }
        try {
            blocker.visible = forward.visible = false; await sample("lit control", true);
            blocker.visible = true; await sample("ray only", false);
            forward.visible = true; await sample("project forward", false);
            forward.visible = false; await sample("forward removed", false);
            const blended = new Mesh(new PlaneGeometry(0.2, 0.2), new MeshPhysicalMaterial({ transparent: true, opacity: 0.5 }));
            blended.position.copy(forward.position); scene.add(blended); await sample("blended forward", false);
            blocker.rayOnly = false; blocker.traced = false; await sample("untraced supplement", false);
            blocker.shadowFromProxy = true; await sample("proxy excludes duplicate map", true);
            blocker.shadowFromProxy = false; blocker.traced = true; await sample("ordinary caster", false);
            blocker.castShadow = false; await sample("caster disabled", true);
            blocker.castShadow = true; blocker.traced = false; blended.visible = false;
            await sample("supplement alone", false);
            blocker.traced = true; blended.visible = true;
            if (mode === "raster") {
                renderer.rayTracedShadows = false; blocker.castShadow = true; blocker.rayOnly = true;
                await sample("explicit maps ignore ray only", true);
                blocker.rayOnly = false; await sample("explicit maps include ordinary", false);
                // The receiver is 3 m away, but sunlight reaches it from outside the camera's culling volume.
                blocker.position.set(6000, 0, 6000); await sample("distant caster", false);
                blocker.position.set(6000, 3, 6000); await sample("distant caster off ray", true);
                blocker.position.set(1, 0, 1);
                receiver.material = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0, transparent: true, opacity: 1 });
                renderer.rayTracedShadows = true; await sample("forward receiver full map", false);
                const missing = new Mesh(new PlaneGeometry(0.2, 0.2), surface);
                missing.position.set(3, 0, 1); missing.castShadow = true; missing.traced = false; scene.add(missing);
                await sample("full maps coexist with supplement", false);
                const sets = renderer.graphicsSnapshot()!.shadowMaps;
                expect(sets.map(m => [m.role, m.depthBytes, m.cascades.length])).toEqual([
                    ["untraced", 4 * 512 * 512 * 4, 4], ["full", 4 * 512 * 512 * 4, 4],
                ]);
                blocker.castShadow = false; await sample("forward receiver lit", true);
                sun.castShadow = false;
                renderer.render(scene, camera); renderer.render(scene, camera);
                expect(renderer.graphicsSnapshot()?.shadowMaps).toEqual([]);
                expect(sets[0]!.cascades.length).toBe(4);
            }
        } finally { renderer.dispose(); }
    }
    writeFile(".nova/shadow-routing.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
});

it("exact graphics > shadow routing > fixed map edges and a thin blocker stay attached to world positions through a camera pan", async () => {
    const width = 192, height = 128, count = width * height;
    const renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.rayTracedShadows = renderer.rayTracedReflections = renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(36, width / height, 0.05, 20);
    camera.position.z = 3;
    const pitch = 6 * Math.tan(Math.PI / 10) / height;
    const sun = new DirectionalLight(0xffffff, 4 * Math.PI);
    sun.position.set(2, 0, 1); sun.castShadow = true; sun.shadow.distance = 8; sun.shadow.mapSize.set(256, 256);
    sun.shadow.contactLength = sun.shadow.normalBias = sun.shadow.bias = 0;
    const material = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0, side: DoubleSide });
    const plane = new Mesh(new PlaneGeometry(6, 5), material); plane.receiveShadow = true; plane.castShadow = false;
    const plate = new Mesh(new PlaneGeometry(0.8, 1.2), material), strip = new Mesh(new PlaneGeometry(0.08, 1.2), material);
    // Both casters are outside the camera frustum. The analytic shadows fall at x=0 and x=-0.8 on z=0.
    plate.position.set(2, 0, 1); strip.position.set(1.2, 0, 1);
    plate.castShadow = strip.castShadow = false;
    scene.add(plane, plate, strip, sun);
    const sheet = new Uint8Array(count * 4 * 6), rows = [];
    try {
        renderer.render(scene, camera);
        const reference = await linearSceneRgb(renderer);
        plate.castShadow = strip.castShadow = true;
        for (const softness of [0, 1]) {
            sun.shadow.softness = softness;
            let first: Float32Array | undefined, peak = 0, rms = 0, samples = 0, error = 0, stripEnergy = 0;
            for (let frame = 0; frame < 16; frame++) {
                const shift = Math.max(0, frame - 7);
                camera.position.x = shift * pitch;
                renderer.render(scene, camera);
                const rgb = await linearSceneRgb(renderer), image = new Float32Array(count);
                for (let i = 0; i < count; ++i) {
                    const col = i % width, row = Math.floor(i / width);
                    const x = (col + shift + 0.5 - width / 2) * pitch, y = (row + 0.5 - height / 2) * pitch;
                    const value = image[i] = rgb[3*i]! / reference[3*i]!;
                    if (!(value >= 0 && value <= 1.01)) throw new Error(`invalid visibility at ${col},${row}: ${value}`);
                    const blocked = Math.abs(y) < 0.6 && (Math.abs(x) < 0.4 || Math.abs(x + 0.8) < 0.04);
                    error += Math.abs(value - (blocked ? 0 : 1));
                    if (Math.abs(x + 0.8) < 0.18 && Math.abs(y) < 0.4) stripEnergy += (1 - value) * pitch * pitch;
                    if (first && col + shift < width && Math.abs(x) < 1.05 && Math.abs(y) < 0.76) {
                        const delta = Math.abs(value - first[i + shift]!);
                        peak = Math.max(peak, delta); rms += delta * delta; samples++;
                    }
                    if (frame === 0 || frame === 7 || frame === 15) {
                        const dest = ((row + height * softness) * width * 3 + col + width * (frame === 0 ? 0 : frame === 7 ? 1 : 2)) * 4;
                        sheet.fill(Math.round(255 * value), dest, dest + 3); sheet[dest+3] = 255;
                    }
                }
                first ??= image;
            }
            rows.push({ softness, peak, rms: Math.sqrt(rms / samples), error: error / (16 * count), stripEnergy: stripEnergy / (16 * 0.08 * 0.8) });
        }
        writeFile(".nova/pan.png", encodePng({ width: 3 * width, height: 2 * height, data: sheet, rowPitch: 12 * width }));
        writeFile(".nova/pan.json", JSON.stringify(rows));
        for (const row of rows) {
            expect(row.peak).toBeLessThan(0.002);
            expect(row.rms).toBeLessThan(0.0002);
            expect(row.error).toBeLessThan(0.03);
            expect(Math.abs(row.stripEnergy - 1)).toBeLessThan(0.14);
        }
        const sets = renderer.graphicsSnapshot()!.shadowMaps;
        expect(sets[0]!.cascades.length).toBe(4);
        expect(sets[0]!.cascades[3]!.farMeters).toBe(8);
        expect(sets[0]!.cascades[0]!.texelMeters).toBeGreaterThan(0);
        const cached = () => nativeService("gpu.resources", {}).cachedFramebuffers as number;
        await waitFrames(10);
        const active = cached();
        sun.castShadow = false;
        renderer.render(scene, camera);
        expect(renderer.graphicsSnapshot()?.shadowMaps).toEqual([{ role: "idle", depthBytes: 4 * 256 * 256 * 4, cascades: [] }]);
        renderer.render(scene, camera);
        expect(renderer.graphicsSnapshot()?.shadowMaps).toEqual([]);
        await waitFrames(10);
        expect(cached()).toBe(active - 4);
    } finally { renderer.dispose(); }
});
