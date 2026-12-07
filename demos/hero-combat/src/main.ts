// Ashen Arena: a third-person combat demo. The rules are in game.ts (they run without a window and are what the tests and replays check); this file
// puts the pieces together: the arena and the hero, the enemies, the camera, the sound, the effects and the HUD, and turns keys and mouse into controls.
//   WASD move (relative to the camera) · Shift run · left mouse light attack (3-hit combo) · right mouse heavy attack · Space dodge roll
//   Tab lock on the nearest enemy · mouse or arrow keys orbit the camera · Esc pause · R restart (after the round, or from the pause menu)
import { AmbientLight, PerspectiveCamera, Renderer, renderConfig, Scene, UI, input, onFixedUpdate, onFrame, registerState, time } from "nova";
import { Bot } from "./bot";
import { CameraRig } from "./camera";
import { BoltViews, EnemyView } from "./enemies";
import { Effects } from "./fx";
import { Game, NO_CONTROLS } from "./game";
import type { Controls, GameEvent } from "./game";
import { HeroRig } from "./hero";
import { Hud } from "./hud";
import { BRAZIERS } from "./level";
import { buildWorld } from "./scene";
import { SoundBank } from "./sound";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(48, renderer.width / renderer.height, 0.1, 400);
scene.add(camera);

const world = buildWorld(renderer, scene);
scene.add(new AmbientLight(0x6070a0, 0.12));
const rig = new HeroRig(scene);
const game = new Game({ hero: rig.humanoid, parent: world.debris, seed: 1, materials: world.props });
game.onHeroPose = (dt) => rig.pose(game, dt);
const cam = new CameraRig(game);
// `view=autoplay` (nova run, golden, package recording, benchmark): a bot plays instead of a person
const bot = renderConfig.view === "autoplay" ? new Bot(game, cam) : null;

let views: EnemyView[] = [];
const bolts = new BoltViews(scene);
const spawnViews = (): void => { views = game.enemies.map((e) => new EnemyView(e, scene)); };
spawnViews();
const fx = new Effects(renderer);

const ui = new UI(renderer, { scale: renderer.height / 720 });
ui.loadDefaultFonts();
const hud = new Hud(ui);
const sound = new SoundBank(game.physics);
sound.audio.follow(camera);
sound.startAmbience(BRAZIERS);

// ---- state the tests, replays and tools can look at
const g = globalThis as unknown as Record<string, unknown>;
g["game"] = game;
g["cam"] = cam;
registerState("game", () => game.snapshot());
registerState("physics", () => game.physics.stateHash());
registerState("crowd", () => game.crowd.stateHash());
registerState("camera", () => ({ yaw: Math.round(cam.yaw * 1000) / 1000, pitch: Math.round(cam.pitch * 1000) / 1000, arm: Math.round(cam.arm * 1000) / 1000 }));

// ---- input: edges are latched once per frame (a frame may run no fixed step, or several) and consumed by the next step
let paused = false;
const latch = { light: false, heavy: false, dodge: false, lock: false, dx: 0, dy: 0, frame: -1, left: false, right: false };

function sample(): void {
    if (latch.frame === time.frame) return;
    latch.frame = time.frame;
    const left = input.isMouseDown(1), right = input.isMouseDown(3);
    if (!paused) {
        if (left && !latch.left) latch.light = true;
        if (right && !latch.right) latch.heavy = true;
        if (input.wasPressed("Space")) latch.dodge = true;
        if (input.wasPressed("Tab")) latch.lock = true;
        latch.dx += input.mouse.dx;
        latch.dy += input.mouse.dy;
    }
    latch.left = left;
    latch.right = right;
    if (input.wasPressed("Escape") && game.state === "playing") setPaused(!paused);
    if (input.wasPressed("R") && (paused || game.state !== "playing")) restart();
}

function setPaused(p: boolean): void {
    paused = p;
    hud.setPaused(p);
    latch.light = latch.heavy = latch.dodge = latch.lock = false;
    latch.dx = latch.dy = 0;
}

function restart(): void {
    for (const v of views) v.dispose(scene);
    game.restart();
    spawnViews();
    cam.reset();
    setPaused(false);
    hud.toast("再来一次 Again", 1.6);
}
hud.onResume = () => setPaused(false);
hud.onRestart = restart;

const wrapEvents = (events: GameEvent[]): void => {
    for (const e of events) handle(e);
};

let heroHurtCount = 0;
function handle(e: GameEvent): void {
    switch (e.type) {
        case "swing":
            sound.play(e.heavy ? "swingHeavy" : "swingLight", e.pos, e.heavy ? 0.9 : 0.7, 0.92 + e.combo * 0.06);
            if (e.heavy || e.combo === 2) { rig.yell(); sound.play("yell", e.pos, 0.55, e.heavy ? 0.85 : 1); }
            break;
        case "hit": {
            const view = views[e.enemy];
            view?.hit(e.dir);
            const metal = e.kind === "brute";
            fx.hit(e.pos, e.dir, e.heavy, metal);
            sound.play(e.heavy ? "hitHeavy" : "hit", e.pos, 0.95, 0.9 + (e.damage % 3) * 0.05);
            if (metal) sound.play("clang", e.pos, 0.55, e.heavy ? 0.8 : 1);
            break;
        }
        case "propHit":
            fx.hit(e.pos, [0, 1], false);
            sound.play(e.kind === "crate" ? "breakCrate" : "clang", e.pos, e.kind === "crate" ? 0.35 : 0.5, 1.3);
            break;
        case "propBreak":
            fx.propBreak(e.pos, e.kind);
            sound.play(e.kind === "crate" ? "breakCrate" : "breakStone", e.pos, 1, 0.95, 55);
            break;
        case "dodge":
            sound.play("roll", e.pos, 0.8);
            fx.footDust(e.pos, 6);
            break;
        case "dodged":
            sound.play("lock", e.pos, 0.5, 1.5);
            hud.toast("闪避 Dodged!", 0.9);
            break;
        case "hurt":
            rig.hurt(e.dir, game.heading);
            fx.heroHurt(e.pos, e.dir);
            hud.flash();
            sound.play("hurt", e.pos, 0.9, 0.95 + (heroHurtCount++ % 3) * 0.05);
            sound.play("hit", e.pos, 0.6, 0.8);
            break;
        case "death":
            fx.death([e.pos[0], e.kind === "drone" ? 1.6 : 1, e.pos[2]], e.kind);
            sound.play(e.kind === "drone" ? "blast" : "death", e.pos, 1, e.kind === "brute" ? 0.75 : 1, 50);
            break;
        case "step":
            sound.step(e.pos, e.kind, e.hero ? 0.8 : 1);
            
            break;
        case "windup":
            if (e.kind === "drone") sound.play("boltCharge", e.pos, 0.6);
            break;
        case "strike":
            if (e.kind !== "drone") sound.play("swingLight", e.pos, 0.7, e.kind === "brute" ? 0.6 : 0.85);
            break;
        case "fire":
            sound.play("boltFire", e.pos, 0.8);
            break;
        case "boltHit":
            fx.boltHit(e.pos);
            sound.play("boltHit", e.pos, 0.9);
            break;
        case "lock":
            sound.play("lock", undefined, 0.5);
            break;
        case "end":
            sound.play(e.result === "won" ? "victory" : "defeat", undefined, 0.8);
            break;
    }
}

onFixedUpdate((dt) => {
    sample();
    if (paused) return;
    const turn = (input.isDown("Left") ? 1 : 0) - (input.isDown("Right") ? 1 : 0) + (input.isDown("Q") ? 1 : 0) - (input.isDown("E") ? 1 : 0);
    const c: Controls = {
        ...NO_CONTROLS,
        moveX: (input.isDown("D") ? 1 : 0) - (input.isDown("A") ? 1 : 0),
        moveZ: (input.isDown("W") ? 1 : 0) - (input.isDown("S") ? 1 : 0),
        run: input.isDown("Left Shift") || input.isDown("Right Shift"),
        light: latch.light, heavy: latch.heavy, dodge: latch.dodge, lock: latch.lock,
        yaw: cam.yaw,
    };
    const dx = latch.dx, dy = latch.dy;
    latch.light = latch.heavy = latch.dodge = latch.lock = false;
    latch.dx = latch.dy = 0;
    // the camera first (its yaw is what the movement of this step is relative to), then the rules
    cam.update(dx, dy, dt, turn);
    c.yaw = cam.yaw;
    if (bot) Object.assign(c, bot.next());
    game.step(dt, c);
    wrapEvents(game.events);
});

let flick = 0;
onFrame((dt) => {
    sample();
    const sdt = paused ? 0 : dt;
    // the hero's hair, face and cape; the enemies
    rig.update(sdt, camera);
    const t = time.elapsed;
    views.forEach((v) => v.update(game, sdt, t));
    bolts.update(game.bolts);
    // braziers flicker
    flick += sdt;
    world.braziers.forEach((b, i) => {
        b.light.intensity = b.base * (0.86 + 0.09 * Math.sin(flick * 11 + i * 2.3) + 0.05 * Math.sin(flick * 23 + i * 5.1));
    });
    // camera
    camera.position.set(cam.position[0], cam.position[1], cam.position[2]);
    camera.lookAt(cam.target[0], cam.target[1], cam.target[2]);
    camera.updateMatrixWorld();
    sound.update();
    hud.update(game, camera, views, dt);
    ui.frame(dt);
    renderer.render(scene, camera);
});
