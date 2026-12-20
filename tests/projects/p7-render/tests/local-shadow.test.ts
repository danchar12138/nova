import { Color, DirectionalLight, DoubleSide, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, RectAreaLight, Renderer, Scene, SpotLight, applyQuality } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("local shadow > independent receiver, light, caster, renderer and preset switches", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["raster", "hybrid", "pt"] as const) {
        const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
        renderer.mode = mode; renderer.antialiasing = "none"; renderer.autoExposure = false;
        renderer.gi.enabled = false; renderer.ao.enabled = false; renderer.caustics.enabled = false;
        if (mode === "pt") {
            renderer.pt.accumulate = true; renderer.pt.accumulateAfter = 1; renderer.radianceCache.enabled = false;
        }
        const scene = new Scene(); scene.background = new Color(0, 0, 0);
        const camera = new PerspectiveCamera(20, 1, 0.05, 20); camera.position.z = 3;
        const surface = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 });
        const receiver = new Mesh(new PlaneGeometry(3, 3), surface);
        const blocker = new Mesh(new PlaneGeometry(1.5, 1.5), new MeshPhysicalMaterial({ color: 0, specularIntensity: 0, side: DoubleSide }));
        blocker.position.set(1, 0, 1); blocker.castShadow = true; blocker.rayOnly = true;
        scene.add(receiver, blocker);
        try {
            for (const light of [new PointLight(0xffffff, 128), new SpotLight(0xffffff, 128), new RectAreaLight(0xffffff, 8000, 0.2, 0.2)]) {
                light.position.set(2, 0, 2); light.lookAt(0, 0, 0); light.castShadow = true; scene.add(light);
                async function sample(label: string, lit: boolean, frames?: number) {
                    renderer.render(scene, camera);
                    const image = await renderer.sceneColor.read(), data = new DataView(image.data), values: number[] = [];
                    expect(image.format).toBe("RGBA16_FLOAT");
                    for (let y = 15; y <= 16; ++y) for (let x = 15; x <= 16; ++x) {
                        for (let c = 0; c < 3; c++) values.push(data.getUint16(y * image.rowPitch + 8 * x + 2 * c, true));
                    }
                    rows.push({ mode, light: light.type, label, values, samples: renderer.ptSamples });
                    if (frames !== undefined && renderer.ptSamples !== frames) failures.push(`${mode}:${light.type}:${label}:samples=${renderer.ptSamples}`);
                    if (!values.every(x => lit ? x > 0x3c00 && x < 0x7c00 : x < 0x2c00)) failures.push(`${mode}:${light.type}:${label}`);
                }
                blocker.visible = false; await sample("lit control", true);
                blocker.visible = true; await sample("blocked", false);
                const pt = mode === "pt";
                if (pt) await sample("stable blocked", false, 2);
                renderer.rayTracedShadows = false; await sample("renderer off", true, pt ? 1 : undefined);
                if (pt) await sample("stable unshadowed", true, 2);
                renderer.rayTracedShadows = true; await sample("renderer restored", false, pt ? 1 : undefined);
                receiver.receiveShadow = true; await sample("sun receiver on", false);
                receiver.receiveShadow = false; await sample("sun receiver off", false);
                receiver.receiveLocalShadow = false; await sample("receiver off", true, pt ? 1 : undefined);
                expect(receiver.clone().receiveLocalShadow).toBe(false);
                receiver.receiveLocalShadow = true; await sample("receiver restored", false);
                light.castShadow = false; await sample("light off", true);
                light.castShadow = true; blocker.castShadow = false; await sample("caster off", true);
                blocker.castShadow = true; await sample("caster restored", false);
                if (mode === "raster" && light instanceof PointLight) {
                    for (const tier of ["low", "medium", "high", "ultra"] as const) {
                        applyQuality(renderer, tier); await sample(tier, tier === "low" || tier === "medium");
                    }
                    renderer.gi.enabled = false; renderer.ao.enabled = false;
                }
                if (light instanceof PointLight) {
                    // Exercise the supplement caster bit on the receiver itself, independently of its local lighting.
                    const sun = new DirectionalLight(0xffffff, 0.001);
                    sun.position.set(1, 0, 1); sun.castShadow = true; sun.shadow.mapSize.set(256, 256);
                    scene.add(sun); receiver.castShadow = true; receiver.traced = false;
                    await sample("untraced sun caster", false);
                    receiver.receiveLocalShadow = false; await sample("untraced receiver off", true);
                    receiver.receiveLocalShadow = true; receiver.shadowFromProxy = true; await sample("proxied sun caster", false);
                    receiver.shadowFromProxy = false; receiver.traced = true; receiver.castShadow = false; scene.remove(sun);
                }
                scene.remove(light);
            }
        } finally { renderer.dispose(); }
    }
    writeFile(".nova/local-shadow.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
});
