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
        expect(renderer.graphicsSnapshot()?.shadowMaps).toEqual([{ role: "idle", depthBytes: 4 * 256 * 256 * 4, receiverSettings: null, cascades: [] }]);
        renderer.render(scene, camera);
        expect(renderer.graphicsSnapshot()?.shadowMaps).toEqual([]);
        await waitFrames(10);
        expect(cached()).toBe(active - 4);
    } finally { renderer.dispose(); }
});

it("exact graphics > shadow routing > sloped receivers retain near shadows while the caster moves", async () => {
    const width = 192, height = 128;
    const renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.rayTracedShadows = renderer.rayTracedReflections = renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
    const scene = new Scene(), camera = new PerspectiveCamera(36, width / height, 0.05, 20);
    camera.position.z = 3;
    const pitch = 6 * Math.tan(Math.PI / 10) / height;
    const sun = new DirectionalLight(0xffffff, 4 * Math.PI);
    sun.position.set(2, 0, 1); sun.castShadow = true; sun.shadow.distance = 8; sun.shadow.mapSize.set(256, 256);
    sun.shadow.contactLength = 0;
    const material = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0, side: DoubleSide });
    const plane = new Mesh(new PlaneGeometry(6, 5), material); plane.receiveShadow = true; plane.castShadow = true;
    const plate = new Mesh(new PlaneGeometry(0.36, 1.2), material);
    plate.castShadow = true;
    scene.add(plane, plate, sun);
    const rows = [], sheet = new Uint8Array(3 * 2 * width * height * 4);
    // Uniform disk on the plane perpendicular to the light axis (slope, 0, 1).
    // A horizontal displacement d on that disk gives the ray slope (slope+d)/(1-slope*d).
    const area = (edge: number, slope: number, gap: number) => {
        const d = edge / (gap * (1 + slope*slope) + slope * edge);
        const t = Math.min(1, Math.max(-1, d / Math.tan(sun.angularSize / 2)));
        return 0.5 + (Math.asin(t) + t * Math.sqrt(1 - t*t)) / Math.PI;
    };
    try {
        // Compare to the same receiving plane with shadows disabled. Keep the moving
        // plate outside the measured region, even at the smallest tested clearance.
        for (const slope of [2, 4, 6]) {
            sun.position.set(slope, 0, 1);
            sun.castShadow = false;
            plate.position.set(2, 0, 0.5);
            renderer.render(scene, camera);
            const reference = await linearSceneRgb(renderer);
            sun.castShadow = true;
            for (const gap of [0.36, 0.75]) {
                const broad = gap > 0.5;
                sun.angularSize = broad ? 0.036 : 0.0093;
                const span = broad ? 64 : 32;
                let dark = 0, centroid = 0, peak = 0, error = 0, widthError = 0;
                for (let i = 0; i < 12; ++i) {
                    const offset = (i - 5.5) * 0.013;
                    plate.position.set(slope * gap + offset, 0, gap);
                    renderer.render(scene, camera);
                    const rgb = await linearSceneRgb(renderer);
                    if (i === 6) {
                        for (let j = 0; j < width * height; ++j) {
                            const x = j % width + (slope/2 - 1) * width, y = Math.floor(j/width) + (broad ? height : 0);
                            const o = (y * width * 3 + x) * 4;
                            sheet.fill(255 * Math.min(1, rgb[j*3]! / reference[j*3]!), o, o+3); sheet[o+3] = 255;
                        }
                    }
                    let energy = 0, moment = 0, target = 0, center = 0;
                    for (let x = width/2 - span; x < width/2 + span; ++x) {
                        const world = (x + 0.5 - width/2) * pitch;
                        const pixel = (64*width + x)*3;
                        const blocked = 1 - rgb[pixel]! / reference[pixel]!;
                        if (!(blocked >= -0.01 && blocked <= 1.01)) throw new Error(`invalid shadow ${blocked}`);
                        if (world < (broad ? -0.92 : -0.45)) dark = Math.max(dark, blocked);
                        energy += blocked * pitch;
                        moment += blocked * pitch * world;
                        const expected = area(offset + 0.18 - world, slope, gap) - area(offset - 0.18 - world, slope, gap);
                        error += Math.abs(blocked - expected);
                        target += expected * pitch;
                        center += expected * pitch * world;
                    }
                    const delta = (energy ? moment / energy : 1) - center/target;
                    centroid += delta;
                    peak = Math.max(peak, Math.abs(delta));
                    widthError += Math.abs(energy - target);
                }
                rows.push({ slope, gap, dark, centroid: centroid/12, peak, error: error/(12*span*2), widthError: widthError/12 });
            }
        }
        writeFile(".nova/near-shadow.png", encodePng({ width: width*3, height: height*2, data: sheet, rowPitch: width*12 }));
        writeFile(".nova/near-shadow.json", JSON.stringify(rows));
        const report = renderer.graphicsSnapshot()!;
        expect(report.sunAngularRadius).toBe(Math.fround(sun.angularSize / 2));
        expect(report.shadowMaps[0]!.receiverSettings?.normalBias).toBe(0);
        expect(report.shadowMaps[0]!.receiverSettings?.bias).toBe(0.25);
        for (const row of rows) {
            expect(row.dark).toBeLessThan(0.005);
            expect(Math.abs(row.centroid)).toBeLessThan(0.02);
            expect(row.peak).toBeLessThan(0.05);
            expect(row.widthError).toBeLessThan(0.06);
            expect(row.error).toBeLessThan(row.gap > 0.5 ? 0.035 : 0.1);
        }
    } finally { renderer.dispose(); }
});

it("exact graphics > shadow routing > subtexel bars retain projected area across the sampling grid", async () => {
    const width = 192, height = 128, pitch = 6 * Math.tan(Math.PI/10) / height;
    const r = new Renderer({ width, height, present: false, upscaler: "off" });
    r.mode = "raster"; r.antialiasing = "none";
    r.autoExposure = r.gi.enabled = r.ao.enabled = r.ssr.enabled = r.caustics.enabled = r.rayTracedShadows = false;
    const scene = new Scene(), camera = new PerspectiveCamera(36, width / height, .05, 20);
    camera.position.z = 3;
    const sun = new DirectionalLight(0xffffff, 4 * Math.PI);
    sun.position.set(6, 0, 1); sun.shadow.distance = 8; sun.shadow.mapSize.set(256, 256); sun.shadow.contactLength = 0;
    const mat = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0, side: DoubleSide });
    const plane = new Mesh(new PlaneGeometry(6, 5), mat), bar = new Mesh(new PlaneGeometry(.05, 1.2), mat);
    plane.receiveShadow = plane.castShadow = bar.castShadow = true;
    bar.position.set(3.6, 0, .6); scene.add(plane, bar, sun);
    try {
        r.render(scene, camera);
        const ref = await linearSceneRgb(r);
        sun.castShadow = true;
        const errors = [];
        for (const rotation of [sun.shadow.rotation, 0]) {
            sun.shadow.rotation = rotation;
            let error = 0;
            for (let i = -11; i <= 11; ++i) {
                bar.position.x = 3.6 + i*.007;
                r.render(scene, camera);
                const rgb = await linearSceneRgb(r);
                const shadow = r.graphicsSnapshot()!.shadowMaps[0]!;
                expect(shadow.depthBytes).toBe(4*256*256*4);
                expect(shadow.cascades[0]!.rotationRadians).toBe(rotation);
                let area = 0;
                for (let y=48; y<80; ++y) for (let x=72; x<120; ++x) {
                    const k = (y*width+x)*3;
                    area += (1 - rgb[k]!/ref[k]!) * pitch/32;
                }
                error += Math.abs(area - .05);
            }
            errors.push(error/23);
        }
        expect(errors[0]!).toBeLessThan(.005);
        expect(errors[0]!).toBeLessThan(errors[1]! * .25);
    } finally { r.dispose(); }
});
