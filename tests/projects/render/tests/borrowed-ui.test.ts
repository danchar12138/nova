import { linearSceneRgb } from "./linear-scene-rgb";
import { display, onDisplayResize, Texture, DataTexture, beginInputFrame, Color, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, TextureUsage, UI, createTexture } from "nova";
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
    const ui = new UI(renderer, { autoFrame: false, forwardInput: false });
    const projectLayer = createTexture({ width: 16, height: 16, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const projectPixels = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
        const i = (y * 16 + x) * 4;
        projectPixels.set([255, 255, 255, 255], i);
    }
    projectLayer.write(projectPixels);
    const image = async () => {
        renderer.render(scene, camera);
        const shot = await renderer.outputTexture.read();
        const bytes = new Uint8Array(shot.data);
        const pixels = new Uint8Array(16 * 16 * 4);
        for (let y = 0; y < 16; y++) pixels.set(bytes.subarray(y * shot.rowPitch, y * shot.rowPitch + 64), y * 64);
        return pixels;
    };
    try {
        const baseline = await image();
        expect(baseline[0]!).toBeLessThan(240);
        const doc = ui.load('<rml><head><style>div{display:block;width:4dp;height:4dp;background-color:#fff;}</style></head><body><div id="marker"></div></body></rml>');
        for (const opacity of [255, 128]) {
            if (opacity === 128) {
                await nextFrame();
                doc.element("marker").style("background-color", "#ffffff80");
                for (let i = 3; i < projectPixels.length; i += 4) if (projectPixels[i]) projectPixels[i] = opacity;
                projectLayer.write(projectPixels);
                renderer.ui = null;
            }
            ui.update(0);
            ui.draw();
            expect(renderer.ui).toBe(null);
            renderer.ui = ui.texture;
            const rmlImage = await image();
            renderer.ui = projectLayer;
            ui.draw();
            expect(renderer.ui).toBe(projectLayer);
            const projectImage = await image();
            let maxDifference = 0, maxError = 0;
            for (let i = 0; i < baseline.length; i++) {
                const alpha = projectPixels[i - i % 4 + 3]! / 255;
                const expected = i % 4 === 3 ? 255 : Math.round(255 * alpha + baseline[i]! * (1 - alpha));
                maxError = Math.max(maxError, Math.abs(rmlImage[i]! - expected), Math.abs(projectImage[i]! - expected));
                maxDifference = Math.max(maxDifference, Math.abs(rmlImage[i]! - projectImage[i]!));
            }
            expect(maxError).toBeLessThan(3);
            expect(maxDifference).toBeLessThan(3);
        }
    } finally { ui.dispose(); renderer.dispose(); projectLayer.dispose(); }
});

it("UI > mismatched project layers fail before blit and remain project owned", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    const layer = createTexture({ width: 16, height: 16, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const pixels = new Uint8Array(16 * 16 * 4);
    pixels.set([255, 0, 0, 255], pixels.length - 4);
    layer.write(pixels);
    try {
        renderer.ui = layer;
        for (const width of [24, 8]) {
            renderer.resize(width, 16);
            expect(() => renderer.render(scene, camera)).toThrow("NV-UI-0001");
            expect(renderer.ui).toBe(layer);
            expect(layer.disposed).toBe(false);
        }
        renderer.resize(16, 16);
        renderer.render(scene, camera);
        const shot = await renderer.outputTexture.read();
        const data = new Uint8Array(shot.data), edge = 15 * shot.rowPitch + 15 * 4;
        expect(data[edge]!).toBeGreaterThan(250);
        expect(data[edge + 1]!).toBeLessThan(4);
    } finally { renderer.dispose(); layer.dispose(); }
});

it("UI > automatic documents follow renderer size without stretching or a second resize", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    scene.background = new Color(0);
    const ui = new UI(renderer, { forwardInput: false });
    try {
        const doc = ui.load('<rml><head><style>div{display:block;width:4dp;height:4dp;background-color:#fff;}</style></head><body><div id="marker"></div></body></rml>');
        for (const [width, height] of [[16, 16], [32, 24], [24, 16]] as const) {
            await nextFrame();
            const before = ui.texture;
            renderer.resize(width, height);
            renderer.render(scene, camera);
            expect(ui.texture.width).toBe(width);
            expect(ui.texture.height).toBe(height);
            expect(renderer.ui).toBe(ui.texture);
            if (width !== 16) expect(before.disposed).toBe(true);
            expect(doc.element("marker").box.width).toBe(4);
            const shot = await renderer.outputTexture.read();
            const bytes = new Uint8Array(shot.data);
            expect(bytes[3 * shot.rowPitch + 3 * 4]!).toBeGreaterThan(245);
            expect(bytes[3 * shot.rowPitch + 4 * 4]!).toBeLessThan(8);
        }
    } finally { ui.dispose(); renderer.dispose(); }
});

it("UI > explicit document dimensions stay under project control", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    const ui = new UI(renderer, { width: 16, height: 16, forwardInput: false });
    const layer = ui.texture;
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 10);
    try {
        renderer.resize(24, 16);
        expect(() => renderer.render(scene, camera)).toThrow("NV-UI-0001");
        expect(ui.texture).toBe(layer);
        expect(layer.disposed).toBe(false);
        ui.resize(24, 16);
        await nextFrame();
        renderer.render(scene, camera);
        expect(renderer.ui).toBe(ui.texture);
    } finally { ui.dispose(); renderer.dispose(); }
});

it("UI > local input remains independent of client input and matches clipped pixels at changing scales", async () => {
    const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    const ui = new UI(renderer, { width: 48, height: 32, forwardInput: false, autoFrame: false });
    try {
        const doc = ui.load('<rml><head><style>div{display:block;width:8dp;height:8dp;overflow:hidden;}#target{width:12dp;height:12dp;background-color:#fff;}</style></head><body><div><div id="target"></div></div></body></rml>');
        let hits = 0;
        doc.on("click", "target", () => hits++);
        const click = (x: number, y: number) => {
            ui.forwardEvent({ type: "mouse_move", x, y });
            for (const down of [true, false]) ui.forwardEvent({ type: "mouse_button", button: 1, down });
            ui.update(0);
        };
        for (const scale of [1, 1.5, 2]) {
            ui.setScale(scale);
            ui.update(0); ui.draw();
            const image = await ui.texture.read(), pixels = new Uint8Array(image.data);
            const before = hits, edge = 8 * scale;
            expect(doc.element("target").box.width).toBe(12);
            beginInputFrame(JSON.stringify([true, false].map(down => ({type:"mouse_button", button:1, down, x:1, y:1}))));
            ui.update(0);
            expect(hits).toBe(before);
            for (const [x, y] of [[edge, 1], [1, edge], [edge - 1, edge - 1]] as const) {
                const visible = x < edge && y < edge;
                expect(pixels[y * image.rowPitch + x * 4 + 3]).toBe(visible ? 255 : 0);
                click(x, y);
                expect(hits).toBe(before + (visible ? 1 : 0));
            }
        }
        expect(renderer.ui).toBe(null);
        expect(() => ui.forwardEvent({ type: "mouse_button", button: 1, down: true, x: 2 })).toThrow("NV-UI-0001");
    } finally { ui.dispose(); renderer.dispose(); }
});

it("UI > replacing automatic output also bypasses its input listener", () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false });
    const ui = new UI(renderer);
    const replacement = createTexture({width:16,height:16,format:"rgba8unorm",usage:TextureUsage.Sampled});
    try {
        const doc = ui.load('<rml><head><style>div{display:block;width:8dp;height:8dp;}</style></head><body><div id="t"></div></body></rml>');
        let clicks = 0;
        doc.on("click", "t", () => clicks++);
        ui.update(0);
        const click = JSON.stringify([true, false].map(down => ({type:"mouse_button", button:1, down, x:3, y:3})));
        renderer.ui = replacement;
        beginInputFrame(click); ui.update(0);
        expect(clicks).toBe(0);
        renderer.ui = null;
        beginInputFrame(click); ui.update(0);
        expect(clicks).toBe(1);
    } finally { ui.dispose(); renderer.dispose(); replacement.dispose(); }
});

it("UI > standalone and attached surfaces isolate same-id documents, events, pixels and stale handles", async () => {
    const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    const screen = new UI(renderer, { forwardInput: false });
    const panel = new UI({ width: 48, height: 24, scale: 2 });
    const load = (ui: UI, width: number, color: string) => ui.load(`<rml><head><style>
        div{display:block;width:${width}dp;height:8dp;background-color:${color};}
    </style></head><body><div id="item"></div></body></rml>`);
    const pixel = async (ui: UI, x: number) => {
        const shot = await ui.texture.read();
        return Array.from(new Uint8Array(shot.data, shot.rowPitch + x * 4, 4)).join(",");
    };
    try {
        expect(() => new UI(renderer)).toThrow("NV-UI-0001");
        let left = 0, right = 0;
        const a = load(screen, 7, "#ff0000").on("click", "item", () => left++);
        screen.frame(0);
        const b = load(panel, 13, "#00ff00").on("click", "item", () => right++);
        panel.frame(0);
        expect(renderer.ui).toBe(screen.texture);
        expect(a.element("item").box.width).toBe(7);
        expect(b.element("item").box.width).toBe(13);
        expect(await pixel(screen, 6)).toBe("255,0,0,255");
        expect(await pixel(screen, 7)).toBe("0,0,0,0");
        expect(await pixel(panel, 25)).toBe("0,255,0,255");
        for (const down of [true, false]) panel.forwardEvent({ type: "mouse_button", x: 20, y: 1, button: 1, down });
        screen.update(0); panel.update(0);
        expect(left).toBe(0); expect(right).toBe(1);
        screen.dispose();
        const replacement = new UI(renderer, { forwardInput: false });
        try {
            load(replacement, 3, "#0000ff"); replacement.frame(0);
            expect(() => a.hide()).toThrow("NV-HANDLE-0001");
            expect(() => a.element("item").style("width", "20dp")).toThrow("NV-HANDLE-0001");
            panel.resize(32, 16, 1);
            b.element("item").style("width", "9dp"); panel.frame(0);
            expect(await pixel(panel, 8)).toBe("0,255,0,255");
            expect(await pixel(panel, 9)).toBe("0,0,0,0");
            panel.dispose(); replacement.frame(0);
            expect(await pixel(replacement, 2)).toBe("0,0,255,255");
            expect(await pixel(replacement, 3)).toBe("0,0,0,0");
        } finally { replacement.dispose(); }
    } finally { screen.dispose(); panel.dispose(); renderer.dispose(); }
});

it("UI > incompatible sampled images fail at the source", () => {
    const storage = createTexture({ width: 4, height: 4, usage: TextureUsage.Storage });
    const array = createTexture({ width: 4, height: 4, arrayLayers: 2, usage: TextureUsage.Sampled });
    try {
        expect(() => Texture.fromGpu(storage)).toThrow("NV-ASSET-0001");
        expect(() => Texture.fromGpu(array)).toThrow("NV-ASSET-0001");
        expect(() => createTexture({ width: 4, height: 4, format: "rgba16float", srgbView: true, usage: TextureUsage.Sampled })).toThrow("NV-GPU-0007");
    } finally { storage.dispose(); array.dispose(); }
});

it("UI > same-frame GPU surface and CPU sRGB reference agree in perspective across updates and resize", async () => {
    const renderer = new Renderer({ width: 64, height: 64, present: false, upscaler: "off" });
    renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.rayTracedReflections = renderer.rayTracedShadows = renderer.gi.enabled = renderer.ssr.enabled = false;
    const panel = new UI({width: 16, height: 16});
    const doc = panel.load(`<rml><head><style>div{display:block;width:24px;height:24px;background-color:#804020;}</style></head><body><div id="t"></div></body></rml>`);
    const material = new MeshBasicMaterial({color: 0xffffff});
    const scene = new Scene(), camera = new PerspectiveCamera(45, 1, 0.01, 20);
    camera.position.z = 2;
    scene.add(new Mesh(new PlaneGeometry(1, 1), material));
    const bind = (map: Texture) => { material.map = map; material.needsUpdate = true; };
    const draw = () => { renderer.render(scene, camera); return linearSceneRgb(renderer); };
    const mid = (32 * 64 + 32) * 3;
    let released = false;
    try {
        const reference = new DataTexture(new Uint8Array([128,64,32,255]), 1, 1);
        reference.colorSpace = "srgb";
        bind(reference);
        const baseline = await draw();
        expect(Math.abs(baseline[mid]! - 0.216)).toBeLessThan(0.003);
        const view = Texture.fromGpu(panel.texture, "srgb");
        expect(view.clone().gpuSource).toBe(panel.texture);
        bind(view); panel.frame(0);
        const actual = await draw();
        expect(Math.max(...actual.map((v,i) => Math.abs(v - baseline[i]!)))).toBeLessThan(0.001);
        doc.element("t").style("background-color", "#208040"); panel.frame(0);
        const changed = await draw();
        expect(Math.abs(changed[mid + 1]! - baseline[mid]!)).toBeLessThan(0.001);
        expect(changed[mid]!).toBeLessThan(0.02);
        panel.resize(24, 24); panel.frame(0);
        expect(() => renderer.render(scene, camera)).toThrow("NV-HANDLE-0001");
        bind(Texture.fromGpu(panel.texture, "linear"));
        const raw = await draw();
        expect(Math.abs(raw[mid + 1]! - 128 / 255)).toBeLessThan(0.002);
        const image = createTexture({width: 1, height: 1, usage: TextureUsage.Sampled | TextureUsage.CopyDst});
        try {
            expect(() => Texture.fromGpu(image, "srgb")).toThrow("NV-ASSET-0001");
            bind(Texture.fromGpu(image));
            image.write(new Uint8Array([255, 0, 0, 255]));
            expect((await draw())[mid]).toBe(1);
            image.write(new Uint8Array([0, 0, 255, 255]));
            expect((await draw())[mid + 2]).toBe(1);
            renderer.dispose(); released = true;
            expect(image.disposed).toBe(false);
        } finally { image.dispose(); }
        expect(panel.texture.disposed).toBe(false);
        panel.frame(0);
    } finally { if (!released) renderer.dispose(); panel.dispose(); }
});

it("UI > perspective projection agrees with pointer hits at near and far edges", async () => {
    const ui = new UI({ width: 160, height: 128 });
    try {
        const doc = ui.load(`<rml><head><style>div{position:absolute;display:block;left:40px;top:24px;width:80px;height:80px;
            transform:perspective(80px) rotateX(30deg);background-color:#fff;}</style></head><body><div id="t"></div></body></rml>`);
        let hits = 0;
        doc.on("click", "t", () => hits++);
        ui.frame(0);
        const image = await ui.texture.read(), pixels = new Uint8Array(image.data);
        // The right edge at y is x=120+(y-64)*tan(30deg)/2. Test both sides at two depths.
        for (const [x, y, inside] of [[110, 42, true], [118, 42, false], [127, 99, true], [134, 99, false]] as const) {
            expect(pixels[y * image.rowPitch + x * 4 + 3]).toBe(inside ? 255 : 0);
            const before = hits;
            for (const down of [true, false]) ui.forwardEvent({ type: "mouse_button", x, y, button: 1, down });
            ui.update(0);
            expect(hits - before).toBe(inside ? 1 : 0);
        }
    } finally { ui.dispose(); }
});

it("UI > display resize synchronizes default targets before input and respects manual takeover", () => {
    const { width, height } = display;
    const renderer = new Renderer({ upscaler: "off" });
    const fixed = new Renderer({ upscaler: "off", present: false });
    const ui = new UI(renderer);
    const resize = (globalThis as unknown as { __nova: { resize(w: number, h: number): void } }).__nova.resize;
    let changes = 0, browserWidth = 0;
    const listener = () => { browserWidth = innerWidth; };
    addEventListener("resize", listener);
    const stop = onDisplayResize(() => changes++);
    try {
        const doc = ui.load(`<rml><head><style>body{display:block;width:100%;height:100%;}div{position:absolute;display:block;right:0px;top:0px;width:12px;height:12px;}</style></head><body><div id="t"></div></body></rml>`);
        let clicks = 0;
        doc.on("click", "t", () => clicks++);
        ui.update(0);
        resize(128, 96);
        resize(128, 96);
        expect(changes).toBe(1);
        expect(display.width).toBe(128);
        expect(browserWidth).toBe(128);
        removeEventListener("resize", listener);
        expect(renderer.width).toBe(128);
        expect(renderer.height).toBe(96);
        expect(fixed.width).toBe(width);
        beginInputFrame(JSON.stringify([true, false].map(down => ({type:"mouse_button", button:1, down, x:118, y:5, clientWidth:128, clientHeight:96}))));
        ui.update(0);
        expect(ui.texture.width).toBe(128);
        expect(doc.element("t").box.x).toBe(116);
        expect(clicks).toBe(1);
        stop();
        renderer.resize(128, 96);
        resize(192, 96);
        expect(browserWidth).toBe(128);
        expect(changes).toBe(1);
        expect(renderer.width).toBe(128);
        expect(() => new Renderer({ width: 128, followDisplay: true })).toThrow("NV-RENDER-0001");
    } finally {
        removeEventListener("resize", listener);
        stop(); ui.dispose(); renderer.dispose(); fixed.dispose(); resize(width, height);
    }
});
