import { Color, DataTexture, MeshPhysicalMaterial, Mesh, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("reference normal scale > preserves independently chosen normal-map axes", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.z = 0.25;
    const material = new MeshPhysicalMaterial({ color: 0xffffff, specularIntensity: 0, roughness: 1 });
    material.normalMap = new DataTexture(new Float32Array([0.75, 0.75, 1, 1]), 1, 1, "rgba32f");
    const receiver = new Mesh(new PlaneGeometry(2, 2), material);
    const lamp = new PointLight(0xffffff, 4 * Math.PI, 0); lamp.position.z = 2; scene.add(receiver, lamp);
    const cases = [[0, 0], [1, 1], [1, 0], [0, 1], [1, 2], [-1, -2], [2, 1], [3, 0.25]];
    const captures: unknown[] = [], failed: string[] = [], metadataFailures: string[] = [];
    try {
        for (const [x, y] of cases) {
            material.normalScale.set(x!, y!); material.needsUpdate = true;
            renderer.render(scene, camera); const image = await renderer.reference.readRadiance();
            const normalMapping = (image as unknown as { normalMapping?: string }).normalMapping ?? null;
            const expected = 1 / Math.sqrt(1 + 0.25 * (x! * x! + y! * y!));
            const limit = 2e-5, name = `${x},${y}`;
            let worst = 0;
            for (const actual of image.pixels) {
                if (!Number.isFinite(actual) || Math.abs(actual - expected) > limit) failed.push(name);
                worst = Math.max(worst, Math.abs(actual - expected));
            }
            if (normalMapping !== "independent-xy") metadataFailures.push(name);
            captures.push({ scale: [x, y], normalMapping, width: image.width, height: image.height, samples: image.samples,
                maxBounces: image.maxBounces, maxRadiance: image.maxRadiance, pixels: Array.from(image.pixels), expected, limit, worst });
            writeFile(".nova/normal-scale-captures.json", JSON.stringify({ schema: 1, texel: [0.75, 0.75, 1], cases: captures }));
        }
        expect(Array.from(new Set(failed))).toEqual([]); expect(metadataFailures).toEqual([]);
    } finally { renderer.dispose(); }
});
