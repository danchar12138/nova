// Example 46: graphics quality presets. applyQuality() sets the renderer's quality settings from a preset: "low", "medium", "high" or
// "ultra"; "auto" uses `preset=<name>` from the command line or nova.json, otherwise it always selects "high". Hardware never changes tiers.
// Run with `nova run examples/46-quality preset=low` to compare the fixed settings.
import {
    BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, applyQuality, createSkyTexture,
    detectQuality, qualityPresets, input, isDeterministic, renderConfig, requestFullscreen, SaveGames, time, UI, windowState, type QualityPreset,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [-0.5, 0.45, 0.6] });
scene.environmentIntensity = 0.6;
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 500);
camera.position.set(0, 4, 14);
camera.lookAt(0, 1, 0);

const ground = new Mesh(new PlaneGeometry(200, 200), new MeshStandardMaterial({ color: 0x9a9a92, roughness: 0.9 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const boxGeometry = new BoxGeometry(1, 1, 1);
const sphereGeometry = new SphereGeometry(0.6, 32, 16);
let seed = 11;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
for (let i = 0; i < 60; i++) {
    const material = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 + random() * 0.6, metalness: i % 5 === 0 ? 1 : 0 });
    material.color.setHSL(random(), 0.5, 0.55);
    const mesh = new Mesh(i % 3 === 0 ? sphereGeometry : boxGeometry, material);
    const h = 0.5 + random() * 2.5;
    mesh.scale.set(1, i % 3 === 0 ? 1 : h, 1);
    mesh.position.set((random() - 0.5) * 30, i % 3 === 0 ? 0.6 : h / 2, (random() - 0.5) * 30 - 4);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
}

const sun = new DirectionalLight(0xfff2dd, 3.2);
sun.position.set(20, 30, 25);
sun.lookAt(0, 0, 0);
sun.castShadow = true;
scene.add(sun);

let applied = applyQuality(renderer, "auto", scene);
const detected = detectQuality();
console.log(`quality preset ${applied} (stable default ${detected.preset}: ${detected.reason}); shadow maps ${qualityPresets[applied].shadowMapSize}`);

(globalThis as any).renderer = renderer;
// This menu belongs to the example, not to the engine or new projects. F10 opens it; view=settings starts it open.
const presets: QualityPreset[] = ["low", "medium", "high", "ultra"];
const saves = new SaveGames();
let visible = renderConfig.view === "settings";
let message = "";
let menu: ReturnType<typeof createMenu> | undefined;
function createMenu() {
    const ui = new UI(renderer);
    ui.loadDefaultFonts();
    const doc = ui.load(`<rml><head><style>
        body { font-family: "Segoe UI"; font-size: 17dp; color: #e2ecf8; }
        #panel { position: absolute; left: 24dp; top: 24dp; width: 440dp; padding: 22dp; background-color: #101923ee; }
        #title { font-size: 26dp; color: #86eed1; margin-bottom: 12dp; }
        #mode, #size, #tier, #note { margin-top: 8dp; }
        #note { color: #ffda95; }
    </style></head><body><div id="panel"><div id="title">画面设置　/　DISPLAY</div>
        <div>F10 关闭　·　F11 切换桌面全屏</div><div id="mode"/><div id="size"/>
        <div id="tier"/><div>1 低　2 中　3 高　4 极高　·　S 保存</div><div id="note"/>
    </div></body></rml>`);
    const fields = new Map<string, string>();
    function label(id: string, value: string) {
        if (fields.get(id) === value) return;
        doc.element(id).text = value;
        fields.set(id, value);
    }
    return { ui, label };
}

// No preferences in deterministic recordings. view=reset starts without applying stored settings.
if (!isDeterministic && windowState() && renderConfig.view !== "reset") {
    try {
        const saved = saves.read<{ preset: QualityPreset; fullscreen: boolean }>("display");
        if (saved && presets.includes(saved.preset) && typeof saved.fullscreen === "boolean") {
            applied = applyQuality(renderer, saved.preset, scene);
            requestFullscreen(saved.fullscreen);
        }
    } catch (e) { message = String(e); visible = true; }
}
(globalThis as any).settings = () => ({
    visible, applied, window: windowState(), width: renderer.width, height: renderer.height,
    uiMatches: !!menu && menu.ui.width === renderer.width && menu.ui.height === renderer.height && renderer.ui === menu.ui.texture,
});
renderer.setAnimationLoop((t) => {
    if (input.wasPressed("F10")) visible = !visible;
    const w = windowState();
    if (w && w.width && w.height && (w.width !== renderer.width || w.height !== renderer.height)) {
        renderer.resize(w.width, w.height);
        camera.aspect = w.width / w.height;
        camera.updateProjectionMatrix();
    }
    const switching = input.wasPressed("F11");
    if (switching) message = w && requestFullscreen(!w.fullscreen) ? "正在切换" : "当前无法切换";
    if (visible) {
        const { ui, label } = menu ??= createMenu();
        ui.resize(renderer.width, renderer.height, Math.max(0.5, Math.min(renderer.width / 800, renderer.height / 600)));
        try {
            presets.forEach((tier, i) => {
                if (input.wasPressed(String(i + 1))) { applied = applyQuality(renderer, tier, scene); message = ""; }
            });
            if (input.wasPressed("S") && !switching && w && !w.pending && !w.error && !isDeterministic) {
                saves.write("display", { preset: applied, fullscreen: w.fullscreen });
                message = "已保存";
            }
        } catch (e) { message = String(e); }
        if (message === "正在切换" && !switching && !w?.pending) message = "";
        label("mode", `${!w ? "无窗口" : w.fullscreen ? "全屏" : "窗口"}　输出 ${renderer.width} × ${renderer.height}`);
        label("size", `内部 ${renderer.renderWidth} × ${renderer.renderHeight}　UI ${ui.scale.toFixed(2)} px/dp`);
        label("tier", `画质　${applied.toUpperCase()}`);
        label("note", w?.error || message || (isDeterministic ? "确定性回放：不读写偏好" : ""));
        ui.frame(time.delta);
    } else if (menu) {
        menu.ui.dispose();
        menu = undefined;
    }
    camera.position.x = Math.sin(t / 4000) * 6;
    camera.lookAt(0, 1, 0);
    renderer.render(scene, camera);
});
