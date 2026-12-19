import { BoxGeometry, Color, DoubleSide, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, Texture, fs } from "nova";
import { expect, it } from "nova/test";

function half(bits: number): number {
    const e = (bits >> 10) & 31, f = (bits & 1023) / 1024;
    return e === 31 ? Number.NaN : (bits & 32768 ? -1 : 1) * (e ? (1 + f) * 2 ** (e - 15) : f * 2 ** -14);
}

it("reference surface origin > preserves a submerged absorber ten micrometres below the interface", async () => {
    const renderer = new Renderer({ width: 4, height: 4, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.surfaceDetail = false;
    renderer.reference.maxRadiance = 0;
    renderer.reference.maxBounces = 8;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 131072;
    const scene = new Scene();
    scene.background = new Color(1, 1, 1);
    const environment = new Texture(new Float32Array(Array.from({ length: 16 }, () => 1)), 2, 2, "rgba32f");
    environment.mapping = "equirectangular";
    environment.generateMipmaps = false;
    scene.environment = environment;
    const water = new Mesh(new BoxGeometry(2, 2, 0.4), new MeshPhysicalMaterial({ color: 0xffffff,
        side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333 }));
    water.position.z = -0.2;
    const absorber = new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ color: 0x000000, side: DoubleSide }));
    scene.add(water, absorber);
    const camera = new PerspectiveCamera(0.1, 1, 0.001, 10);
    camera.position.z = 1;
    camera.lookAt(0, 0, 0);
    const fresnel = ((1.333 - 1) / (1.333 + 1)) ** 2;
    const cases = [[0.01, 1, 0], [0.00001, 1, 0], [0.00001, 0.1, 0], [0.0001, 1, 10], [0.0001, -1, 0],
        [0.00001, 100, 0], [0.00001, 100, 10], [0.00001, 1000, 0], [0.00001, 1000, 10]];
    const captures: unknown[] = [];
    try {
        for (const [gap, scale, translation] of cases) {
            water.scale.x = scale!;
            water.scale.y = water.scale.z = Math.abs(scale!);
            water.position.z = -0.2 * Math.abs(scale!);
            water.position.x = absorber.position.x = camera.position.x = translation!;
            absorber.position.z = -gap! * Math.abs(scale!);
            camera.position.z = Math.abs(scale!);
            camera.lookAt(translation!, 0, 0);
            renderer.reference.sampleOffset = 2621440;
            renderer.render(scene, camera);
            const shot = await renderer.sceneColor.read();
            expect(shot.format).toBe("RGBA16_FLOAT");
            const data = new DataView(shot.data);
            let worst = 0;
            const pixels: number[] = [];
            for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) for (let c = 0; c < 3; c++) {
                const value = half(data.getUint16(y * shot.rowPitch + x * 8 + c * 2, true));
                if (!Number.isFinite(value)) throw new Error("Nonfinite contact capture");
                pixels.push(value);
                worst = Math.max(worst, Math.abs(value - fresnel));
            }
            console.log(JSON.stringify({ name: "submerged absorber Fresnel", gap, scale, translation, expected: fresnel, worst, limit: 0.004 }));
            captures.push({ gap, scale, translation, width: 4, height: 4, pixels });
            fs.writeFile(".nova/reference-contact.json", JSON.stringify({ version: 1, ior: 1.333, fovDegrees: 0.1,
                spp: 131072, sampleOffset: 2621440, maxBounces: 8, limit: 0.004, cases: captures }));
            expect(worst).toBeLessThan(0.004);
        }
    } finally {
        renderer.dispose();
    }
});
