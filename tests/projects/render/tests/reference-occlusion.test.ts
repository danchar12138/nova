import { Color, DataTexture, DoubleSide, Mesh, MeshBasicMaterial, OpenPBRMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("reference geometric occlusion > traces visibility without multiplying baked AO into direct or environment transport", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.z = 0.25;
    const receiver = new Mesh(new PlaneGeometry(2, 2), new OpenPBRMaterial());
    const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.z = 2; lamp.castShadow = true;
    const blocker = new Mesh(new PlaneGeometry(0.2, 0.2), new MeshBasicMaterial({ color: 0x000000, side: DoubleSide }));
    blocker.position.z = 1; blocker.castShadow = true;
    const environment = new DataTexture(new Float32Array(4 * 2 * 4).fill(1), 4, 2, "rgba32f");
    environment.mapping = "equirectangular";
    scene.add(receiver, lamp);
    const cases = [
        { name: "point no AO", texel: null, env: false, blocked: false, bounces: 0, spp: 16 },
        { name: "point black AO", texel: 0, env: false, blocked: false, bounces: 0, spp: 16 },
        { name: "point fractional AO", texel: 64, env: false, blocked: false, bounces: 0, spp: 16 },
        { name: "point white AO", texel: 255, env: false, blocked: false, bounces: 0, spp: 16 },
        { name: "blocked black AO", texel: 0, env: false, blocked: true, bounces: 0, spp: 16 },
        { name: "blocked white AO", texel: 255, env: false, blocked: true, bounces: 0, spp: 16 },
        { name: "environment black AO", texel: 0, env: true, blocked: false, bounces: 0, spp: 16384 },
        { name: "environment white AO", texel: 255, env: true, blocked: false, bounces: 0, spp: 16384 },
        { name: "environment continued black AO", texel: 0, env: true, blocked: false, bounces: 1, spp: 16384 },
    ];
    const captures: object[] = [], failed: string[] = [], metadataFailures: string[] = [];
    try {
        for (const [index, row] of cases.entries()) {
            const texture = row.texel === null ? null : new DataTexture(new Uint8Array([row.texel, row.texel, row.texel, 255]), 1, 1);
            receiver.material = new OpenPBRMaterial({ baseColor: new Color(1, 1, 1), specularWeight: 0, occlusionMap: texture });
            if (row.env) scene.remove(lamp); else scene.add(lamp);
            if (row.blocked) scene.add(blocker); else scene.remove(blocker);
            scene.environment = row.env ? environment : null;
            renderer.reference.spp = renderer.reference.samplesPerFrame = row.spp;
            renderer.reference.maxBounces = row.bounces;
            renderer.reference.sampleOffset = index * 16384;
            renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance();
            if (image.visibility !== "geometry") metadataFailures.push(row.name);
            const expected = row.blocked ? 0 : 1;
            const limit = row.env ? 6 * Math.sqrt(4 / row.spp) + 0.001 : 2e-5;
            let worst = 0;
            for (const actual of image.pixels) {
                if (!Number.isFinite(actual) || Math.abs(actual - expected) > limit) failed.push(row.name);
                worst = Math.max(worst, Math.abs(actual - expected));
            }
            captures.push({ name: row.name, visibility: image.visibility ?? null, aoTexel: row.texel, environment: row.env, blocked: row.blocked,
                width: image.width, height: image.height, samples: image.samples, sampleOffset: image.sampleOffset,
                maxBounces: image.maxBounces, maxRadiance: image.maxRadiance, pixels: Array.from(image.pixels), expected, limit, worst });
            writeFile(".nova/geometric-occlusion-captures.json", JSON.stringify({ version: 1, fovDegrees: 0.001,
                lightDistanceMetres: 2, intensityCandela: 4 * Math.PI, reflectance: 1, environmentRadiance: 1, cases: captures }));
            console.log(JSON.stringify({ name: "reference geometric occlusion", case: row.name, expected,
                actual: Array.from(image.pixels.slice(0, 3)), worst, limit }));
        }
        expect(Array.from(new Set(failed))).toEqual([]);
        expect(metadataFailures).toEqual([]);
    } finally { renderer.dispose(); }
});
