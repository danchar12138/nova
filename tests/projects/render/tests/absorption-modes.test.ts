import { BoxGeometry, Color, DirectionalLight, DoubleSide, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("mode absorption > executes the shared correction in all render modes including forward and photon passes", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    renderer.autoExposure = false; renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const scene = new Scene(); scene.background = new Color(0.1, 0.1, 0.1);
    const camera = new PerspectiveCamera(45, 1, 0.01, 100); camera.position.set(0, 0.5, 3); camera.lookAt(0, 0, 0);
    const glass = new Mesh(new BoxGeometry(1, 1, 1), new MeshPhysicalMaterial({ transmission: 1, roughness: 0,
        attenuationColor: new Color(0, 1e-6, 0.5), attenuationDistance: 1, thickness: 1, side: DoubleSide, transparent: true }));
    const ground = new Mesh(new PlaneGeometry(4, 4), new MeshStandardMaterial({ color: 0xffffff, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2; ground.position.y = -0.6;
    const sun = new DirectionalLight(0xffffff, 1); sun.position.set(2, 4, 3);
    scene.add(glass, ground, sun);
    const rows: object[] = []; let photons = 0;
    try {
        for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
            renderer.mode = mode; renderer.render(scene, camera);
            const image = await renderer.sceneColor.read();
            expect(image.format).toBe("RGBA16_FLOAT");
            const data = new DataView(image.data);
            for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let c = 0; c < 3; c++) {
                expect((data.getUint16(y * image.rowPitch + x * 8 + c * 2, true) >>> 10) & 31).not.toBe(31);
            }
            const stats = { ...renderer.caustics.stats }; photons += stats.photons;
            rows.push({ mode, width: image.width, height: image.height, finite: true, caustics: stats });
        }
        writeFile(".nova/absorption-modes.json", JSON.stringify({ version: 1, cases: rows }));
        expect(photons).toBeGreaterThan(0);
    } finally { renderer.dispose(); }
});
