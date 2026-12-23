import { Color, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, TextureUsage, UI, createTexture } from "nova";
import { expect, it, nextFrame } from "nova/test";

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

it("UI > submits a sized element once per frame and composites actual pixels", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(); scene.background = new Color(0);
    const camera = new PerspectiveCamera(45, 1, 0.01, 10);
    const ui = new UI(renderer, { forwardInput: false });
    const pixel = async () => {
        renderer.render(scene, camera);
        const shot = await renderer.outputTexture.read();
        return new Uint8Array(shot.data)[2 * shot.rowPitch + 2 * 4]!;
    };
    try {
        const doc = ui.load('<rml><head><style>div{width:4dp;height:4dp;background-color:#fff;}</style></head><body><div id="marker"></div></body></rml>');
        const marker = doc.element("marker");
        expect(await pixel()).toBeLessThan(8);
        expect(marker.box.width).toBe(0); // no browser default stylesheet
        expect(ui.lastFrame.vertices).toBe(0);
        marker.style("display", "block");
        await nextFrame();
        expect(await pixel()).toBeGreaterThan(245);
        expect(marker.box.width).toBe(4);
        expect(ui.lastFrame.vertices).toBeGreaterThan(0);
        expect(renderer.ui).toBe(ui.texture);
        doc.hide();
        await nextFrame();
        expect(await pixel()).toBeLessThan(8);
        renderer.resize(24, 24); ui.resize(24, 24); doc.show();
        await nextFrame();
        expect(await pixel()).toBeGreaterThan(245);
        ui.dispose();
        expect(await pixel()).toBeLessThan(8);
        expect(renderer.ui).toBe(null);
    } finally { ui.dispose(); renderer.dispose(); }
});

it("UI > respects project textures and explicit scheduling", () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    const layer = createTexture({ width: 16, height: 16, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    layer.write(new Uint8Array(16 * 16 * 4));
    try {
        for (const autoFrame of [true, false]) {
            const ui = new UI(renderer, { autoFrame, forwardInput: false });
            try {
                const previous = autoFrame ? layer : null;
                renderer.ui = previous;
                renderer.render(scene, camera);
                expect(renderer.ui).toBe(previous);
                ui.frame(0);
                const submitted = ui.lastFrame;
                renderer.render(scene, camera); renderer.render(scene, camera);
                expect(ui.lastFrame).toBe(submitted);
                expect(renderer.ui).toBe(ui.texture);
            } finally { ui.dispose(); }
        }
    } finally { renderer.dispose(); layer.dispose(); }
});

it("UI > RmlUi and a project GPU layer composite over the same rendered scene", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(); scene.background = new Color(0.12, 0.24, 0.36);
    const camera = new PerspectiveCamera(45, 1, 0.01, 10);
    const ui = new UI(renderer, { forwardInput: false });
    const projectLayer = createTexture({ width: 16, height: 16, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const projectPixels = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
        const i = (y * 16 + x) * 4;
        projectPixels.set([255, 255, 255, 255], i);
    }
    projectLayer.write(projectPixels);
    const image = async () => {
        renderer.render(scene, camera);
        return new Uint8Array((await renderer.outputTexture.read()).data);
    };
    try {
        const doc = ui.load('<rml><head><style>div{width:4dp;height:4dp;background-color:#fff;}</style></head><body><div id="marker"></div></body></rml>');
        doc.element("marker").style("display", "block");
        await nextFrame();
        const rmlImage = await image();
        expect(rmlImage[(12 * 16 + 12) * 4]!).toBeGreaterThan(15);
        expect(rmlImage[(12 * 16 + 12) * 4]!).toBeLessThan(100);
        expect(rmlImage[0]!).toBeGreaterThan(245);
        expect(rmlImage[3]!).toBeGreaterThan(245);

        ui.dispose();
        renderer.ui = projectLayer;
        const projectImage = await image();
        expect(projectImage[(12 * 16 + 12) * 4]!).toBeGreaterThan(15);
        expect(projectImage[(12 * 16 + 12) * 4]!).toBeLessThan(100);
        expect(projectImage[0]!).toBeGreaterThan(245);
        expect(projectImage[3]!).toBeGreaterThan(245);
        let maxDifference = 0;
        for (let i = 0; i < rmlImage.length; i++) maxDifference = Math.max(maxDifference, Math.abs(rmlImage[i]! - projectImage[i]!));
        expect(maxDifference).toBeLessThan(3);
    } finally { ui.dispose(); renderer.dispose(); projectLayer.dispose(); }
});
