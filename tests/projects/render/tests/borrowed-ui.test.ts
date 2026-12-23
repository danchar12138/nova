import { Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, TextureUsage, UI, createTexture } from "nova";
import { expect, it } from "nova/test";

it("borrowed UI > releases owned HUD-less targets but not a project layer during fog and refraction teardown", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    const layer = createTexture({ width: 16, height: 16, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    layer.write(new Uint8Array(16 * 16 * 4));
    const camera = new PerspectiveCamera(45, 1, 0.01, 10); camera.position.z = 1;
    const scene = new Scene();
    const glass = new Mesh(new PlaneGeometry(0.5, 0.5), new MeshPhysicalMaterial({ transmission: 1, transparent: true }));
    glass.position.z = 0.2;
    scene.add(glass, new Mesh(new PlaneGeometry(2, 2), new MeshPhysicalMaterial()));
    try {
        renderer.ui = layer; renderer.rayTracedReflections = false; renderer.ssr.enabled = true;
        renderer.fog.enabled = true; renderer.fog.resolution = [8, 8, 8];
        renderer.render(scene, camera); await renderer.sceneColor.read();
        const owned = renderer.hudlessTexture!;
        renderer.dispose(); renderer.dispose();
        expect(layer.disposed).toBe(false);
        expect(owned.disposed).toBe(true);
    } finally { renderer.dispose(); if (!layer.disposed) layer.dispose(); }
});


it("UI > attaches to the renderer and submits its current document automatically", () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene();
    const camera = new PerspectiveCamera(45, 1, 0.01, 10);
    const ui = new UI(renderer, { forwardInput: false });
    const doc = ui.load("<rml><head><style>div{width:4dp;height:4dp;background-color:#fff;}</style></head><body><div id=\"marker\"></div></body></rml>");
    doc.show();
    try {
        renderer.render(scene, camera);
        expect(renderer.ui).toBe(ui.texture);
    } finally { ui.dispose(); renderer.dispose(); }
});
