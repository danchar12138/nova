import { Color, DataTexture, DirectionalLight, DoubleSide, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("coat normal > independent specular direction on primary surfaces and reflected paths", async () => {
    const rows: object[] = [], failures: string[] = [];
    const tex = (r: number) => new DataTexture(new Uint8Array([r, 128, 238, 255]), 1, 1);
    const plus = tex(191), minus = tex(64);
    // A single constant BC5 block: X and Y endpoints only, Z must come from the coat's own encoding.
    const bc5 = new DataTexture(new Uint8Array([191, 191, 0, 0, 0, 0, 0, 0, 128, 128, 0, 0, 0, 0, 0, 0]), 4, 4);
    bc5.format = "bc5";
    for (const mode of ["reference", "raster", "hybrid", "pt"] as const) {
        const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
        renderer.mode = mode; renderer.antialiasing = "none"; renderer.autoExposure = false;
        renderer.gi.enabled = false; renderer.ao.enabled = false; renderer.caustics.enabled = false;
        renderer.reference.spp = renderer.reference.samplesPerFrame = 64;
        renderer.reference.maxBounces = 3; renderer.reference.maxRadiance = 0;
        const scene = new Scene(); scene.background = new Color(0, 0, 0);
        const camera = new PerspectiveCamera(4, 1, 0.01, 20); camera.position.z = 2;
        const mat = new MeshPhysicalMaterial({ color: 0, clearcoat: 1, clearcoatRoughness: 0.25, specularIntensity: 0 });
        const plane = new Mesh(new PlaneGeometry(4, 4), mat);
        const sun = new DirectionalLight(0xffffff, Math.PI); sun.position.set(Math.sqrt(3), 0, 1); sun.angularSize = 0;
        scene.add(plane, sun);
        try {
            async function sample(label: string, lit: boolean) {
                mat.needsUpdate = true;
                renderer.render(scene, camera);
                const values: number[] = [];
                if (mode === "reference") {
                    const { pixels } = await renderer.reference.readRadiance();
                    for (const i of [119, 120, 135, 136]) values.push(pixels[3 * i]!);
                } else {
                    const image = await renderer.sceneColor.read(), view = new DataView(image.data);
                    for (const i of [119, 120, 135, 136]) {
                        const bits = view.getUint16((i >> 4) * image.rowPitch + (i & 15) * 8, true);
                        const e = bits >> 10;
                        values.push(e >= 31 ? NaN : ((bits & 1023) + (e ? 1024 : 0)) * 2 ** (Math.max(1, e) - 25));
                    }
                }
                rows.push({ mode, label, values });
                if (!values.every(v => Number.isFinite(v) && (lit ? v > 0.5 : v >= 0 && v < 0.05))) failures.push(`${mode}:${label}`);
                return values;
            }
            await sample("flat", false);
            mat.clearcoatNormalMap = plus; await sample("tilted", true);
            mat.clearcoatNormalScale = 0; await sample("scale zero", false);
            mat.clearcoatNormalScale = 1;
            mat.normalMap = minus; await sample("opposed base", true);
            mat.clearcoatNormalMap = bc5; await sample("bc5 coat", true);
            mat.normalMap = null; mat.clearcoatNormalMap = minus; await sample("opposed coat", false);
            sun.position.x *= -1; await sample("reverse", true);
            if (mode === "raster") {
                mat.transparent = true; await sample("forward", true);
                mat.clearcoatNormalScale = 0; await sample("forward scale zero", false);
                mat.clearcoatNormalScale = 1; mat.transparent = false;
            }
            // A local X mirror preserves the V direction, both baked and on an instance.
            mat.clearcoatNormalMap = new DataTexture(new Uint8Array([128,191,238,255]),1,1);
            sun.position.set(0,Math.sqrt(3),1);
            plane.geometry.computeTangents();
            await sample("V baseline",true);
            plane.scale.x = -1;
            const instance = await sample("V instance",true);
            if (mode === "raster") {
                mat.transparent = true; await sample("V forward instance",true);
                mat.transparent = false;
            }
            plane.scale.x = 1;
            const original = plane.geometry;
            const baked = original.clone().scale(-1,1,1);
            const indices = baked.index!.array;
            for (let i=0; i<indices.length; i+=3) [indices[i+1],indices[i+2]] = [indices[i+2]!,indices[i+1]!];
            plane.geometry = baked;
            const reflected = await sample("V baked",true);
            for (const [i,value] of reflected.entries()) expect(Math.abs(value - instance[i]!)).toBeLessThan(0.01);
            plane.geometry = original;
            sun.position.set(-Math.sqrt(3),0,1);
            mat.clearcoatNormalMap = minus;
            mat.clearcoat = 0; await sample("weight zero", false);
            mat.clearcoat = 1; mat.clearcoatNormalMap = null; await sample("removed", false);
            if (mode === "reference") {
                scene.remove(sun);
                const card = new Mesh(new PlaneGeometry(3, 3), new MeshBasicMaterial({ color: new Color(64, 64, 64), side: DoubleSide }));
                card.position.set(2, 0, 1.15); card.rotation.y = -Math.PI / 2; scene.add(card);
                mat.clearcoatNormalMap = plus; await sample("bounce", true);
                mat.clearcoatNormalMap = minus; await sample("bounce away", false);
            }
        } finally { renderer.dispose(); }
    }
    writeFile(".nova/coat-normal.json", JSON.stringify({ rows, failures }));
    expect(failures).toEqual([]);
});
