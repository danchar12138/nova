// First-person shooter starter: walk, jump, shoot boxes that get knocked about, reload, a HUD and spatial sound.
// The rules are in game.ts (no rendering, so tests and `nova sim` run them).
//   WASD move · Space jump · left mouse fire · R reload · hold right mouse (or arrow keys) to look · B debug view
import {
    Atmosphere, AudioSystem, BoxGeometry, DebugView, DirectionalLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, Renderer,
    Scene, UI, applyQuality, bakeTexture, input, onFixedUpdate, onFrame, patterns, registerState, sim, time,
} from "nova";
import { Game, type Controls } from "./game";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(75, renderer.width / renderer.height, 0.05, 2000);
// Sky and sun: a physical atmosphere lights the scene; bloom and vignette finish the picture. applyQuality (below) picks shadows, GI, AO,
// reflections, ray tracing and dynamic resolution for this graphics card; nova.json "render" has the best upscaler.
const atmosphere = new Atmosphere();
atmosphere.setSunElevation(38, 200);   // degrees above the horizon, compass azimuth (180 = from the south, +Z)
atmosphere.groundAlbedo = [0.09, 0.14, 0.045];
renderer.atmosphere = atmosphere;
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 80;
scene.add(sun);
atmosphere.sun = sun;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
renderer.post.get("bloom")!.enabled = true;
renderer.post.get("vignette")!.enabled = true;

const game = new Game({ targets: 6 });
(globalThis as unknown as { game: Game }).game = game;   // reachable from `nova ctl eval` and replay checks
registerState("game", () => game.snapshot());
registerState("physics", () => game.physics.stateHash());

// Static scenery: one mesh per static body is enough here.
const concrete = bakeTexture(256, 256, (u, v) => patterns.plaster(u, v, { seed: 5, color: [0.62, 0.63, 0.65] }));
const grey = new MeshStandardMaterial({ map: concrete, roughness: 0.85 });
const lawn = bakeTexture(256, 256, (u, v) => patterns.grass(u, v, { seed: 2 }));
lawn.repeat = [6, 6];   // the floor's top face is 50 m wide: one tile = 8 m
const floor = new Mesh(new BoxGeometry(50, 1, 50), new MeshStandardMaterial({ map: lawn, roughness: 0.95 }));
floor.position.set(0, -0.5, 0);
floor.receiveShadow = true;
scene.add(floor);
const addBlock = (x: number, y: number, z: number, w: number, h: number, d: number): void => {
    const m = new Mesh(new BoxGeometry(w, h, d), grey);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
};
addBlock(0, 2, -25.5, 50, 4, 1); addBlock(0, 2, 25.5, 50, 4, 1); addBlock(-25.5, 2, 0, 1, 4, 50); addBlock(25.5, 2, 0, 1, 4, 50);
addBlock(0, 1, -8, 6, 2, 1); addBlock(-9, 1, 4, 1, 2, 6); addBlock(9, 1, 4, 1, 2, 6);

// Targets follow their physics body.
const targetMaterial = new MeshPhysicalMaterial({ color: 0xd05a3c, roughness: 0.5, clearcoat: 0.8, clearcoatRoughness: 0.1 });
const targetMeshes = new Map<number, Mesh>();

const ui = new UI(renderer, { scale: renderer.height / 720 });
ui.loadDefaultFonts();
const hud = ui.loadFile("ui/hud.rml");
const audio = new AudioSystem({ physics: game.physics });
audio.follow(camera);
const sounds = {
    shot: audio.createTone(160, 0.08), hit: audio.createTone(700, 0.05), kill: audio.createTone(440, 0.2), empty: audio.createTone(90, 0.05),
    reload: audio.createTone(250, 0.15), jump: audio.createTone(300, 0.05),
};
const debug = new DebugView(renderer);
applyQuality(renderer, "auto", scene);   // after the scene has its sun

let yaw = 0, pitch = 0;
let fireHeld = false;

onFixedUpdate((dt) => {
    const look = input.isMouseDown(3);
    if (look) { yaw -= input.mouse.dx * 0.003; pitch -= input.mouse.dy * 0.003; }
    if (input.isDown("Left")) yaw += 1.8 * dt;
    if (input.isDown("Right")) yaw -= 1.8 * dt;
    if (input.isDown("Up")) pitch += 1.2 * dt;
    if (input.isDown("Down")) pitch -= 1.2 * dt;
    pitch = Math.max(-1.4, Math.min(1.4, pitch));
    fireHeld = input.isMouseDown(1) || input.isDown("F");
    const controls: Controls = {
        moveX: (input.isDown("D") ? 1 : 0) - (input.isDown("A") ? 1 : 0),
        moveZ: (input.isDown("W") ? 1 : 0) - (input.isDown("S") ? 1 : 0),
        jump: input.isDown("Space"), fire: fireHeld, reload: input.isDown("R"),
    };
    game.step(dt, controls, yaw, pitch);
    for (const e of game.events) audio.play(sounds[e], { position: game.lastShot?.to ?? game.eye, volume: 0.5 });
    if (game.state !== "playing") {
        sim.report({ state: game.state, kills: game.kills, shots: game.shots, accuracy: game.shots ? Math.round((game.hits / game.shots) * 100) / 100 : 0 });
        sim.finish();   // ends a `nova sim` run; does nothing otherwise
    }
});

onFrame(() => {
    const e = game.eye;
    camera.position.set(e[0], e[1], e[2]);
    camera.rotation.set(pitch, yaw, 0, "YXZ");

    for (const [id, t] of game.targets) {
        let m = targetMeshes.get(id);
        if (!m) {
            m = new Mesh(new BoxGeometry(0.8, 0.8, 0.8), targetMaterial);
            m.castShadow = true;
            scene.add(m);
            targetMeshes.set(id, m);
        }
        const s = t.body.state;
        m.position.set(s.position![0]!, s.position![1]!, s.position![2]!);
        m.quaternion.set(s.rotation![0]!, s.rotation![1]!, s.rotation![2]!, s.rotation![3]!);
    }
    for (const [id, m] of targetMeshes) if (!game.targets.has(id)) { scene.remove(m); targetMeshes.delete(id); }

    hud.element("ammo").text = game.reloading > 0 ? "…" : game.ammo;
    hud.element("kills").text = game.kills;
    hud.element("time").text = Math.ceil(game.timeLeft);
    hud.element("banner").text = game.state === "won" ? "胜利 Victory!" : game.state === "timeout" ? "时间到 Time's up" : "";
    audio.update();
    ui.frame(time.delta);
    renderer.render(scene, camera);
    if (input.isDown("B")) {
        debug.physics(game.physics, e, 30);
        debug.render(camera, ui.texture);
    }
});
