import { Color, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("reference absorption > retains authored near-black and zero transmittance over actual path lengths", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    renderer.reference.maxBounces = 4; renderer.reference.maxRadiance = 0;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100);
    const emitter = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ color: new Color(1, 1, 1) }));
    scene.add(emitter);
    const cases = [
        { name: "near black and zero", color: [1e-6, 1e-5, 0], depth: 1, distance: 1, energy: 1 },
        { name: "half distance", color: [1e-8, 0.25, 1], depth: 2, distance: 1, energy: 1 },
        { name: "double distance", color: [1e-6, 1e-4, 0.5], depth: 1, distance: 2, energy: 1 },
        { name: "bright source", color: [1e-6, 1e-5, 0], depth: 1, distance: 1, energy: 131072 },
        { name: "disabled absorption", color: [0, 0, 0], depth: Infinity, distance: 1, energy: 1 },
        { name: "wide optical depth", color: [1e-30, 1e-20, 1e-10], depth: 1, distance: 0.5, energy: 1 },
    ];
    const captures: object[] = [], failed: string[] = [];
    try {
        for (const [index, row] of cases.entries()) {
            const color = row.color.map(Math.fround);
            renderer.reference.cameraMedium = new MeshPhysicalMaterial({ transmission: 1,
                attenuationColor: new Color(color[0]!, color[1]!, color[2]!), attenuationDistance: row.depth });
            (emitter.material as MeshBasicMaterial).color.setRGB(row.energy, row.energy, row.energy);
            (emitter.material as MeshBasicMaterial).needsUpdate = true;
            emitter.position.z = -row.distance;
            renderer.reference.sampleOffset = index * 16;
            renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance();
            const expected = color.map((value) => row.energy * (row.depth === Infinity ? 1 : value ** (row.distance / row.depth)));
            let worst = 0;
            for (const [index, actual] of image.pixels.entries()) {
                const wanted = expected[index % 3]!;
                const tolerance = Math.max(2e-5 * wanted, 1e-37);
                if (!Number.isFinite(actual) || Math.abs(actual - wanted) > tolerance) failed.push(row.name);
                worst = Math.max(worst, Math.abs(actual - wanted));
            }
            captures.push({ name: row.name, width: image.width, height: image.height, samples: image.samples,
                sampleOffset: image.sampleOffset, maxRadiance: image.maxRadiance, maxBounces: image.maxBounces,
                color, attenuationDistanceMetres: Number.isFinite(row.depth) ? row.depth : null,
                pathMetres: row.distance, sourceRadiance: row.energy, expected, pixels: Array.from(image.pixels), worst });
            writeFile(".nova/absorption-captures.json", JSON.stringify({ version: 1, fovDegrees: 0.001, cases: captures }));
            console.log(JSON.stringify({ name: "reference absorption", case: row.name, expected,
                actual: Array.from(image.pixels.slice(0, 3)), worst }));
        }
        expect(Array.from(new Set(failed))).toEqual([]);
    } finally { renderer.dispose(); }
});
