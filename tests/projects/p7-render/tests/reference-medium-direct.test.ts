import { Atmosphere, BoxGeometry, Color, DoubleSide, LeafMaterial, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("reference medium direct > attenuates both eye and finite shadow segments inside a closed dielectric", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    renderer.reference.maxBounces = 0; renderer.reference.maxRadiance = 0;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const camera = new PerspectiveCamera(0.001, 1, 0.0001, 100); camera.position.y = 10;
    const receiver = new Mesh(new PlaneGeometry(1, 1), new LeafMaterial({ color: new Color(1, 1, 1), diffuseTransmittance: new Color(0, 0, 0) }));
    receiver.position.set(0, 10, -0.25);
    const light = new PointLight(0xffffff, 4 * Math.PI, 0); light.position.set(0, 10, 1.75);
    const body = new Mesh(new BoxGeometry(20, 20, 20), new MeshPhysicalMaterial()); body.position.y = 10;
    scene.add(receiver, light);
    const air = new Atmosphere(); air.sunIntensity = 0; air.starBrightness = 0; air.nightSky = [0, 0, 0];
    air.rayleigh = 1e5; air.turbidity = 0; air.ozone = 0; air.groundAlbedo = [0, 0, 0];
    const cases = [
        { name: "air", color: [1, 1, 1], medium: false }, { name: "clear dielectric", color: [1, 1, 1], medium: true },
        { name: "gray dielectric", color: [0.5, 0.5, 0.5], medium: true },
        { name: "colored dielectric", color: [0.25, 0.5, 0.75], medium: true },
        { name: "near black dielectric", color: [1e-4, 1e-6, 0], medium: true },
        { name: "clear dielectric displaces air", color: [1, 1, 1], medium: true, air: true },
        { name: "clear standard surface", color: [1, 1, 1], medium: true, standard: true },
        { name: "gray standard surface", color: [0.5, 0.5, 0.5], medium: true, standard: true },
    ];
    const captures: object[] = [], failed: string[] = [];
    try {
        for (const [index, row] of cases.entries()) {
            const color = row.color.map(Math.fround);
            const material = new MeshPhysicalMaterial({ transmission: 1, roughness: 0, side: DoubleSide,
                ior: 1.333, attenuationColor: new Color(color[0]!, color[1]!, color[2]!), attenuationDistance: 1 });
            receiver.material = row.standard ? new MeshPhysicalMaterial({ color: new Color(1, 1, 1),
                specularIntensity: 0, metalness: 0, roughness: 1 }) : new LeafMaterial({ color: new Color(1, 1, 1),
                diffuseTransmittance: new Color(0, 0, 0) });
            body.material = material;
            if (row.medium) scene.add(body); else scene.remove(body);
            renderer.reference.cameraMedium = row.medium ? material : null;
            renderer.atmosphere = row.air ? air : null;
            renderer.reference.sampleOffset = index * 16;
            renderer.render(scene, camera);
            const image = await renderer.reference.readRadiance();
            const expected = color.map((value) => value ** 2.25);
            let worst = 0;
            for (const [index, actual] of image.pixels.entries()) {
                const wanted = expected[index % 3]!;
                if (!Number.isFinite(actual) || Math.abs(actual - wanted) > Math.max(2e-5 * wanted, 1e-37)) failed.push(row.name);
                worst = Math.max(worst, Math.abs(actual - wanted));
            }
            captures.push({ name: row.name, color, medium: row.medium, air: !!row.air, standard: !!row.standard, width: image.width, height: image.height,
                samples: image.samples, sampleOffset: image.sampleOffset, maxBounces: image.maxBounces, maxRadiance: image.maxRadiance,
                expected, pixels: Array.from(image.pixels), worst });
            writeFile(".nova/medium-direct-captures.json", JSON.stringify({ version: 1, fovDegrees: 0.001,
                eyeMetres: 0.25, shadowMetres: 2, attenuationDistanceMetres: 1,
                intensityCandela: 4 * Math.PI, reflectance: 1, cases: captures }));
            console.log(JSON.stringify({ name: "reference medium direct", case: row.name, expected, actual: Array.from(image.pixels.slice(0, 3)), worst }));
        }
        expect(Array.from(new Set(failed))).toEqual([]);
    } finally { renderer.atmosphere = null; renderer.dispose(); air.dispose(); }
});
