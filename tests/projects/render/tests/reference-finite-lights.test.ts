import { Color, DoubleSide, LeafMaterial, Mesh, MeshPhysicalMaterial, OrthographicCamera, PlaneGeometry, PointLight, RectAreaLight, Renderer, Scene, SpotLight } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

// Unit Lambertian plane normal to the lamp. A uniformly luminous sphere has projected solid angle
// pi * (radius / distance)^2. For an absorbing medium integrate in projected disk area, not solid angle.
function sphereTransmission(d: number, radius: number, attenuation: number): number {
    let sum = 0;
    for (let i = 0; i < 8192; i++) {
        const q = (i + 0.5) / 8192;
        const segment = Math.sqrt(d * d - radius * radius * q) - radius * Math.sqrt(1 - q);
        sum += attenuation ** (segment + 0.0001);
    }
    return sum / 8192;
}

it("reference finite lights > physical distances, projected solid angle and bounded visibility", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = "reference"; renderer.caustics.enabled = false;
    const ref = renderer.reference; ref.maxBounces = 0; ref.maxRadiance = 0;
    const camera = new OrthographicCamera(-1e-7, 1e-7, 1e-7, -1e-7, 0.000001, 10); camera.position.z = 0.0001;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const receiver = new Mesh(new PlaneGeometry(0.06, 0.06), new LeafMaterial({ color: 0xffffff, diffuseTransmittance: new Color(0, 0, 0) }));
    const blocker = new Mesh(new PlaneGeometry(8, 8), new MeshPhysicalMaterial({ color: 0, side: DoubleSide }));
    const medium = new MeshPhysicalMaterial({ transmission: 1, ior: 1.33, attenuationColor: new Color(0.25, 0.25, 0.25), attenuationDistance: 1 });
    scene.add(receiver, blocker);
    const rows: object[] = [], failures: string[] = [];
    async function sample(label: string, kind: "point" | "spot" | "rect", d: number, radius = 0, z = 0, absorption = false, count = 1, tilt = 0) {
        const lamps = [];
        for (let i = 0; i < count; ++i) {
            const intensity = Math.PI * d * d / count;
            const lamp = kind === "rect" ? new RectAreaLight(0xffffff, 100 * Math.PI / count, d / 10, d / 10)
                : kind === "spot" ? new SpotLight(0xffffff, intensity, 0, 1.45, 0.1) : new PointLight(0xffffff, intensity);
            if (!(lamp instanceof RectAreaLight)) lamp.radius = radius;
            if (lamp instanceof SpotLight && count > 1) { lamp.angle = 0.3; lamp.penumbra = 0; }
            lamp.position.set(d * Math.sin(tilt), 0, d * Math.cos(tilt)); lamp.castShadow = true; scene.add(lamp); lamps.push(lamp);
        }
        blocker.visible = z > 0; blocker.position.z = z;
        ref.cameraMedium = absorption ? medium : null;
        ref.samplesPerFrame = ref.spp = radius || kind === "rect" ? 256 : 8;
        renderer.render(scene, camera);
        const image = await ref.readRadiance();
        // Exact projected integral for the square [-a, a]^2 at unit distance, divided by its area.
        const a = 0.05, b = Math.sqrt(1 + a * a);
        let expected = kind === "rect" ? Math.atan(a / b) / (a * b) : absorption ? sphereTransmission(d, radius, 0.25) : Math.cos(tilt);
        if (d <= radius || (z > 0 && z < d - radius)) expected = 0;
        else if (z > 0 && radius > 0 && z < d - radius * radius / d) {
            // A plane between the near pole and the tangent circle exposes a projected cap.
            const x2 = radius * radius - (d - z) ** 2;
            expected = d * d * x2 / (radius * radius * (x2 + z * z));
        }
        const mean = [0, 0, 0];
        for (let i = 0; i < image.pixels.length; ++i) mean[i % 3]! += image.pixels[i]! / (image.width * image.height);
        const limit = expected === 0 ? 1e-6 : radius ? 0.006 : 0.0005;
        if (image.samples !== ref.spp || !mean.every(v => Number.isFinite(v) && Math.abs(v - expected) < limit)) failures.push(label);
        rows.push({ label, kind, d, radius, z, absorption, count, tilt, mean, expected, limit, samples: image.samples });
        for (const lamp of lamps) scene.remove(lamp);
    }
    try {
        await sample("point control", "point", 1);
        await sample("point 2mm", "point", 0.002);
        await sample("spot 2mm", "spot", 0.002);
        await sample("point near blocker", "point", 0.002, 0, 0.0005);
        await sample("point last half mm", "point", 1, 0, 0.9995);
        await sample("point beyond", "point", 1, 0, 1.0001);
        await sample("rect control", "rect", 1);
        await sample("rect half mm", "rect", 0.0005);
        await sample("rect blocker", "rect", 0.001, 0, 0.0005);
        await sample("rect beyond", "rect", 0.001, 0, 0.00101);
        await sample("sphere 0.5", "point", 1, 0.5);
        await sample("sphere 0.8", "point", 1, 0.8);
        await sample("scaled sphere", "point", 0.002, 0.0016);
        await sample("spot sphere", "spot", 1, 0.8);
        await sample("sphere interior blocker", "point", 1, 0.8, 0.9);
        await sample("sphere front blocker", "point", 1, 0.8, 0.1);
        await sample("absorption control", "point", 1, 0, 0, true);
        await sample("absorption to sphere", "point", 1, 0.8, 0, true);
        await sample("many spheres", "point", 1, 0.8, 0, false, 12);
        await sample("tiny sphere", "point", 1, 0.00001);
        await sample("near surface", "point", 1, 0.999);
        await sample("inside sphere", "point", 1, 1.1);
        await sample("sphere boundary", "point", 1, 1);
        await sample("sphere cap", "point", 1, 0.8, 0.22);
        await sample("many hard spots", "spot", 0.002, 0, 0, false, 12);
        await sample("many rectangles", "rect", 0.0005, 0, 0, false, 12);
        await sample("oblique point", "point", 0.002, 0, 0, false, 1, Math.PI / 3);
        await sample("oblique sphere", "point", 1, 0.4, 0, false, 1, Math.PI / 3);
        await sample("oblique hard spots", "spot", 0.002, 0.0008, 0, false, 12, Math.PI / 3);
        writeFile(".nova/finite-lights.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
