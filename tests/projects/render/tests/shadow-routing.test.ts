import { Color, DirectionalLight, DoubleSide, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SlangMaterial } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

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
                blocker.castShadow = false; await sample("forward receiver lit", true);
            }
        } finally { renderer.dispose(); }
    }
    writeFile(".nova/shadow-routing.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
});
