import { Mesh, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SlangMaterial, createGraphicsPipeline } from "nova";
import { expect, it } from "nova/test";

it("graphics variants > isolates project vertex and pixel macros in color and motion pipelines", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false }); renderer.autoExposure = false; renderer.antialiasing = "none";
    const scene = new Scene(), camera = new PerspectiveCamera(40, 1, 0.01, 10); camera.position.z = 1;
    const file = "graphics-variant.slang", macros = ["LEVEL=2"];
    const a = new SlangMaterial({ file }), b = new SlangMaterial({ file, defines: macros });
    macros[0] = "LEVEL=4";
    const plane = new Mesh(new PlaneGeometry(2, 2), a); scene.add(plane);
    try {
        for (const material of [a, b, a, b]) {
            plane.material = material; renderer.render(scene, camera);
            const image = await renderer.sceneColor.read(); const view = new DataView(image.data);
            const offset = 8 * image.rowPitch + 8 * 8;
            expect([view.getUint16(offset, true), view.getUint16(offset + 2, true)]).toEqual(material === a ? [0x3c00, 0x4000] : [0x4000, 0x4400]);
        }
        expect(b.defines).toEqual(["LEVEL=2"]);
    } finally { renderer.dispose(); }
});

it("graphics variants > rejects unrepresentable manifest macros before lookup", () => {
    for (const macro of ["", "A\tB", "A\nB", "A\rB", "A\x1fB", "A\0B"]) {
        let rejected = false;
        try {
            createGraphicsPipeline({ file: "graphics-variant.slang", vertexEntry: "vsMain", pixelEntry: "psMain", defines: [macro] }).dispose();
        } catch (error) { rejected = String(error).includes("invalid graphics macro"); }
        expect(rejected).toBe(true);
    }
});
