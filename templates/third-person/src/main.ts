// Third-person action starter: a character with idle / walk animation, jump and a sword swing, enemies that chase it over a
// navigation mesh, a HUD (RML), sound effects and save games. The rules live in game.ts (no rendering, so tests and `nova sim` can
// run them); this file only shows them.
//   WASD move · Space jump · J attack · Left/Right turn the camera · F5 save · F9 load · R restart after the round · B debug view (physics, nav, skeleton)
import {
    Atmosphere, AudioSystem, BoxGeometry, CylinderGeometry, DebugView, DirectionalLight, GLTFLoader, Group, Mesh, MeshPhysicalMaterial,
    MeshStandardMaterial, PerspectiveCamera, Renderer, SaveGames, Scene, UI, applyQuality, bakeTexture, input, onFixedUpdate, onFrame, patterns,
    registerState, sim, time,
} from "nova";
import { Game, WORLD_MASK, type Controls } from "./game";
import { BOXES } from "./level";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(55, renderer.width / renderer.height, 0.1, 2000);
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

const lawn = bakeTexture(256, 256, (u, v) => patterns.grass(u, v, { seed: 2 }));
lawn.repeat = [5, 5];   // the floor's top face is 40 m wide: one tile = 8 m
const stone = bakeTexture(256, 256, (u, v) => patterns.stone(u, v, { seed: 3 }));
for (const [i, b] of BOXES.entries()) {
    const size: [number, number, number] = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
    const material = i === 0
        ? new MeshStandardMaterial({ map: lawn, roughness: 0.95 })
        : new MeshStandardMaterial({ map: stone, color: 0xe6dccb, roughness: 0.8 });
    const m = new Mesh(new BoxGeometry(...size), material);
    m.position.set((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2);
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
}

const game = new Game({ enemies: 4 });
(globalThis as unknown as { game: Game }).game = game;   // reachable from `nova ctl eval` and replay checks
registerState("game", () => game.snapshot());
registerState("physics", () => game.physics.stateHash());
registerState("crowd", () => game.crowd.stateHash());

// The hero: a skinned glTF with its own animator.
const gltf = await new GLTFLoader().loadAsync("assets/character.glb");
const hero = new Group();
hero.add(gltf.scene);
scene.add(hero);
const animator = gltf.animator!;
animator.play("idle");

const enemyMaterial = new MeshPhysicalMaterial({ color: 0xc04040, roughness: 0.5, clearcoat: 0.8, clearcoatRoughness: 0.1 });
const enemyMeshes = game.enemies.map(() => {
    const m = new Mesh(new CylinderGeometry(0.4, 0.4, 1.7, 16), enemyMaterial);
    m.castShadow = true;
    scene.add(m);
    return m;
});

// HUD and sound.
const ui = new UI(renderer, { scale: renderer.height / 720 });
ui.loadDefaultFonts();
const hud = ui.loadFile("ui/hud.rml");
const audio = new AudioSystem({ physics: game.physics, occlusionMask: WORLD_MASK });
audio.follow(camera);
const sounds = {
    attack: audio.createTone(330, 0.12), hit: audio.createTone(180, 0.1), kill: audio.createTone(520, 0.25),
    hurt: audio.createTone(120, 0.15), jump: audio.createTone(440, 0.08),
};
const saves = new SaveGames({ version: 1 });

applyQuality(renderer, "auto", scene);   // after the scene has its sun

let cameraYaw = 0;
const debug = new DebugView(renderer);

onFixedUpdate((dt) => {
    if (input.isDown("Left")) cameraYaw += 1.8 * dt;
    if (input.isDown("Right")) cameraYaw -= 1.8 * dt;
    const controls: Controls = {
        moveX: (input.isDown("D") ? 1 : 0) - (input.isDown("A") ? 1 : 0),
        moveZ: (input.isDown("W") ? 1 : 0) - (input.isDown("S") ? 1 : 0),
        jump: input.isDown("Space"),
        attack: input.isDown("J") || input.isMouseDown(1),
    };
    if (game.state !== "playing" && input.wasPressed("R")) game.restart();
    game.step(dt, controls, cameraYaw);
    for (const e of game.events) {
        const at = game.position;
        audio.play(sounds[e], { position: [at[0], at[1] + 1, at[2]], volume: 0.5 });
    }
    if (game.state !== "playing") sim.report({ state: game.state, score: game.score, hp: Math.round(game.hp), time: Math.round(game.elapsed * 10) / 10 });
    if (game.state !== "playing") sim.finish();   // ends a `nova sim` run; does nothing otherwise
});

onFrame(() => {
    if (input.wasPressed("F5")) saves.write("quick", game.toSave());
    if (input.wasPressed("F9")) { const s = saves.read<ReturnType<Game["toSave"]>>("quick"); if (s) game.load(s); }

    // Hero follows the character; animation follows what it does.
    const p = game.position;
    hero.position.set(p[0], p[1], p[2]);
    hero.rotation.y = game.heading + Math.PI / 2;   // the model's arm points along +x
    const speed = Math.hypot(game.character.state.velocity?.[0] ?? 0, game.character.state.velocity?.[2] ?? 0);
    animator.play(speed > 0.5 ? "walk" : "idle", { fade: 0.15 });
    if (game.sinceAttack < 0.45) animator.setLayer("attack", "wave", { mode: "override", maskRoot: "upperArm", fade: 0.05, time: game.sinceAttack });
    else animator.clearLayer("attack", 0.1);
    animator.update(time.delta);

    game.enemies.forEach((e, i) => {
        const m = enemyMeshes[i]!;
        m.visible = e.alive;
        if (e.alive) { const a = game.crowd.agent(e.agent).position!; m.position.set(a[0]!, 0.85, a[2]!); }
    });

    // Camera behind the character, looking at its head.
    const dist = 6, height = 3.2;
    camera.position.set(p[0] + Math.sin(cameraYaw) * dist, p[1] + height, p[2] + Math.cos(cameraYaw) * dist);
    camera.lookAt(p[0], p[1] + 1.2, p[2]);

    // HUD.
    hud.element("hp").text = Math.round(game.hp);
    hud.element("score").text = game.score;
    hud.element("enemies").text = game.aliveEnemies;
    hud.element("hpfill").style("width", `${Math.max(0, game.hp)}%`);
    hud.element("banner").text = game.state === "won" ? "胜利 Victory!" : game.state === "lost" ? "失败 Defeated" : "";

    audio.update();
    ui.frame(time.delta);
    const showDebug = input.isDown("B");
    renderer.render(scene, camera);
    if (showDebug) {
        debug.physics(game.physics, [p[0], p[1], p[2]], 30);
        debug.nav(game.nav);
        debug.skeleton(animator, hero.matrixWorld.elements);
        debug.render(camera, ui.texture);
    }
});
