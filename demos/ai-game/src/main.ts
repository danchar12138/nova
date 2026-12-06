// Lumen Scavenger (拾光者): title -> round -> pause -> result. This file wires input, camera, sky, sound and the HUD to the rules in game.ts
// and the picture in stage.ts. See README.md for how to play.
//   WASD move · mouse aim · left mouse fire · Shift dash · Space / right mouse nova blast · Q E turn the camera · Esc pause
import {
    Atmosphere, Bloom, ColorGrade, DirectionalLight, FilmGrain, PerspectiveCamera, Renderer, SaveGames, Scene, SpringVec3, UI, Vector3, Vignette, applyQuality, detectQuality, qualityPresets, renderConfig, type QualityPreset, display,
    input, isDeterministic, onFrame, random, registerState, sim, time, AudioSystem, type UIDocument,
} from "nova";
import { GameAudio } from "./audio";
import { Bot } from "./bot";
import { DT, NO_CONTROLS, TIME_LIMIT, Game, type Controls, type GameEvent } from "./game";
import { Fx } from "./fx";
import { Stage } from "./stage";
import { SHARD_COUNT } from "./world";

type Mode = "title" | "loading" | "playing" | "paused" | "ending" | "result";

// ---- renderer, sky, camera -------------------------------------------------------------------------------------------------------

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(48, renderer.width / renderer.height, 0.3, 900);
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.aerialScale = 6;
renderer.atmosphere = atmosphere;
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 95;
scene.add(sun);
atmosphere.sun = sun;
// Medium is the target look: it keeps 1440p above 60 fps. Weak graphics cards get "low"; `preset=` on the command line overrides.
const detected = detectQuality().preset;
applyQuality(renderer, renderConfig.preset in qualityPresets ? (renderConfig.preset as QualityPreset) : detected === "low" ? "low" : "medium", scene);

renderer.fog.enabled = true;
renderer.fog.density = 0.006;
renderer.fog.heightFalloff = 0.09;
renderer.fog.baseHeight = 0;
renderer.fog.anisotropy = 0.65;
const bloom = renderer.post.get<Bloom>("bloom")!;
Object.assign(bloom, { enabled: true, intensity: 0.07, radius: 0.72 });
const vignette = renderer.post.get<Vignette>("vignette")!;
Object.assign(vignette, { enabled: true, style: "natural", intensity: 0.55 });
const grade = renderer.post.get<ColorGrade>("color-grade")!;
Object.assign(grade, { enabled: true, saturation: 1.2, contrast: 1.08 });
const grain = renderer.post.get<FilmGrain>("film-grain")!;
Object.assign(grain, { enabled: true, intensity: 0.035, size: 1.2 });

const fx = new Fx(renderer);

// ---- state --------------------------------------------------------------------------------------------------------------------------

let seed = random.int(1000, 99999);
let game = new Game({ seed });
let stage = new Stage(renderer, scene, fx, game.world);
let mode: Mode = "title";
let endingT = 0;
let pendingSeed: number | null = null;
let accumulator = 0;
let elapsedUi = 0;
const saves = new SaveGames({ version: 1, directory: ".nova/saves" });
let best = 0;
try { best = saves.read<{ score: number }>("best")?.score ?? 0; } catch { best = 0; }
const bot = sim.active ? new Bot(game, 0.9) : null;

Object.defineProperty(globalThis, "game", { get: () => game, configurable: true });
Object.defineProperty(globalThis, "appMode", { get: () => mode, configurable: true });
registerState("game", () => game.snapshot());
(globalThis as unknown as { renderer: Renderer }).renderer = renderer;

// ---- sound -------------------------------------------------------------------------------------------------------------------------

const audio = sim.active ? null : new GameAudio(new AudioSystem());
audio?.startMusic();
audio?.system.follow(camera);

// ---- UI ---------------------------------------------------------------------------------------------------------------------------

const ui = new UI(renderer, { scale: renderer.height / 720 });
ui.loadDefaultFonts();
const doc: UIDocument = ui.loadFile("ui/game.rml");
const $ = (id: string) => doc.element(id);
const show = (id: string, on: boolean): void => { $(id).class("hidden", !on); };
const cache = new Map<string, string>();
/** Sets the text of an element only when it changed. */
const setText = (id: string, value: string | number): void => {
    const v = String(value);
    if (cache.get(id) === v) return;
    cache.set(id, v);
    $(id).text = v;
};
const setStyle = (id: string, name: string, value: string): void => {
    const k = `${id}|${name}`;
    if (cache.get(k) === value) return;
    cache.set(k, value);
    $(id).style(name, value);
};

function showScreens(): void {
    show("title", mode === "title");
    show("pause", mode === "paused");
    show("result", mode === "result");
    show("loading", mode === "loading");
    show("hud", mode === "playing" || mode === "paused" || mode === "ending");
}

let toastText = "", toastT = 0;
const toast = (text: string, seconds = 2.2): void => { toastText = text; toastT = seconds; };

// ---- flow --------------------------------------------------------------------------------------------------------------------------

function sound(name: Parameters<GameAudio["play"]>[0], volume = 1): void { audio?.play(name, { volume }); }

function resetRound(): void {
    game = new Game({ seed });
    bot?.reset(game);
    stage.group.visible = true;
    accumulator = 0;
    cache.clear();
    toastT = 0;
    toast("守住碎片，活下去 · Survive and gather the shards", 3.2);
    mode = "playing";
    showScreens();
    sound("start", 0.8);
}

/** Starts a round for `nextSeed` (rebuilding the island when the seed changed). */
function beginRound(nextSeed: number): void {
    if (nextSeed === seed && mode !== "title") { resetRound(); return; }
    if (nextSeed === seed) { resetRound(); return; }
    pendingSeed = nextSeed;
    mode = "loading";
    showScreens();
}

function rebuild(nextSeed: number): void {
    seed = nextSeed;
    stage.dispose();
    game = new Game({ seed });
    stage = new Stage(renderer, scene, fx, game.world);
    resetRound();
}

function goTitle(): void {
    mode = "title";
    game = new Game({ seed });
    showScreens();
}

function randomSeed(): number { return random.int(1000, 99999); }

doc.on("click", "btn-start", () => { sound("click"); beginRound(titleSeed); });
doc.on("click", "btn-seed", () => { sound("click"); titleSeed = randomSeed(); });
doc.on("click", "btn-resume", () => { sound("click"); mode = "playing"; showScreens(); });
doc.on("click", "btn-restart", () => { sound("click"); beginRound(seed); });
doc.on("click", "btn-title", () => { sound("click"); goTitle(); });
doc.on("click", "btn-again", () => { sound("click"); beginRound(seed); });
doc.on("click", "btn-newseed", () => { sound("click"); beginRound(randomSeed()); });
doc.on("click", "btn-title2", () => { sound("click"); goTitle(); });
let titleSeed = seed;

// ---- input -> controls ---------------------------------------------------------------------------------------------------------------

let camYaw = 0;
let mouseSeen = false;
input.onEvent((e) => { if (e.type === "mouse_move") mouseSeen = true; });
let lastAim = 0;

/** The point of the ground (at the hunter's height) under the mouse cursor. */
function groundUnderMouse(): { x: number; z: number } | null {
    const nx = (input.mouse.x / display.width) * 2 - 1, ny = 1 - (input.mouse.y / display.height) * 2;
    const th = Math.tan((camera.fov * Math.PI) / 360);
    const dir = new Vector3(nx * th * camera.aspect, ny * th, -1).applyQuaternion(camera.quaternion).normalize();
    const planeY = stage.hero.root.position.y + 1.2;
    if (dir.y >= -0.01) return null;
    const t = (planeY - camera.position.y) / dir.y;
    return { x: camera.position.x + dir.x * t, z: camera.position.z + dir.z * t };
}

function readControls(): Controls {
    const sy = Math.sin(camYaw), cy = Math.cos(camYaw);
    const fx_ = -sy, fz = -cy, rx = cy, rz = -sy;
    const f = (input.isDown("W") || input.isDown("Up") ? 1 : 0) - (input.isDown("S") || input.isDown("Down") ? 1 : 0);
    const r = (input.isDown("D") || input.isDown("Right") ? 1 : 0) - (input.isDown("A") || input.isDown("Left") ? 1 : 0);
    let moveX = fx_ * f + rx * r, moveZ = fz * f + rz * r;
    const l = Math.hypot(moveX, moveZ);
    if (l > 1) { moveX /= l; moveZ /= l; }
    if (mouseSeen) {
        const p = groundUnderMouse();
        if (p) lastAim = Math.atan2(p.x - game.x, p.z - game.z);
    }
    if (demo) lastAim = 2.3;
    return {
        moveX, moveZ, aim: lastAim,
        fire: input.isMouseDown(1) || (demo && demoFrame >= 130),
        dash: input.isDown("Left Shift") || input.isDown("Right Shift"),
        nova: input.isDown("Space") || input.isMouseDown(3),
    };
}

// ---- camera ----------------------------------------------------------------------------------------------------------------------------

const camTarget = new SpringVec3([game.x, 1, game.z], { frequency: 4.5, damping: 1 });
let camSnap = true;
function updateCamera(dt: number): void {
    const t = time.elapsed;
    if (mode === "title" || mode === "loading") {
        const sp = game.world.spawn;
        const yaw = t * 0.08 + 0.6;
        const r = 30;
        camera.position.set(sp.x + Math.sin(yaw) * r, sp.y + 11 + Math.sin(t * 0.2) * 1.2, sp.z + Math.cos(yaw) * r);
        camera.lookAt(sp.x * 0.55, sp.y + 2.5, sp.z * 0.55);
        camSnap = true;
        return;
    }
    if (mode === "playing") {
        camYaw += ((input.isDown("E") ? 1 : 0) - (input.isDown("Q") ? 1 : 0)) * 1.7 * dt;
    }
    const gy = stage.hero.root.position.y;
    let ox = 0, oz = 0;
    if (mouseSeen) {
        const p = groundUnderMouse();
        if (p) {
            const dx = p.x - game.x, dz = p.z - game.z, d = Math.min(9, Math.hypot(dx, dz));
            const a = Math.atan2(dx, dz);
            ox = Math.sin(a) * d * 0.28;
            oz = Math.cos(a) * d * 0.28;
        }
    }
    const goal: [number, number, number] = [game.x + ox, gy + 1.0, game.z + oz];
    if (camSnap) { camTarget.value = [...goal]; camTarget.velocity = [0, 0, 0]; camSnap = false; }
    const target = camTarget.update(dt, goal);
    const dist = 22, pitch = 1.0;
    const shake = stage.shake * stage.shake;
    const sx = (Math.sin(t * 47.3) + Math.sin(t * 31.7)) * 0.25 * shake, sz = (Math.sin(t * 41.1) + Math.sin(t * 27.9)) * 0.25 * shake;
    camera.position.set(
        target[0] + Math.sin(camYaw) * Math.cos(pitch) * dist + sx, target[1] + Math.sin(pitch) * dist + sz * 0.6, target[2] + Math.cos(camYaw) * Math.cos(pitch) * dist + sz,
    );
    camera.lookAt(target[0], target[1], target[2]);
}

// ---- sky ---------------------------------------------------------------------------------------------------------------------------------

function updateSky(): void {
    const progress = mode === "title" || mode === "loading" ? 0.04 : Math.min(1, game.time / TIME_LIMIT);
    const elevation = 17 - 14.5 * progress;
    atmosphere.setSunElevation(Math.round(elevation * 20) / 20, 236);
    renderer.toneMappingExposure = atmosphere.suggestedExposure(0.8, 8);
    renderer.fog.density = 0.005 + 0.007 * progress;
}

// ---- HUD ---------------------------------------------------------------------------------------------------------------------------------

const fmtTime = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function updateHud(dt: number): void {
    const g = game;
    setText("score", g.score.toLocaleString("en-US"));
    setText("mult", `x${g.multiplier.toFixed(1)}`);
    setStyle("combo-fill", "width", `${Math.round((g.comboT / 3) * 100)}%`);
    setText("combo-text", g.combo >= 2 ? `连击 Combo ${g.combo}` : "");
    const left = g.timeLeft;
    setText("time", fmtTime(left));
    $("time").class("warn", left < 60);
    for (let i = 0; i < SHARD_COUNT; i++) {
        $(`pip${i}`).class("on", i < g.shardsCollected);
        $(`pip${i}`).class("part", i === g.attuning && i >= g.shardsCollected);
    }
    setText("shard-text", `光之碎片 Shards ${g.shardsCollected} / ${SHARD_COUNT}`);
    const hpPct = Math.round((g.hp / 100) * 100);
    setStyle("hp-fill", "width", `${hpPct}%`);
    setStyle("hp-fill", "background-color", hpPct > 50 ? "#55e08a" : hpPct > 25 ? "#ffc84a" : "#ff5a4a");
    setText("hp-text", `${Math.ceil(g.hp)} / 100`);
    setStyle("dash-fill", "width", `${Math.round((1 - g.dashCd / 1.4) * 100)}%`);
    setStyle("nova-fill", "width", `${Math.round((1 - g.novaCd / g.novaCooldown) * 100)}%`);
    setText("power", g.power > 0 ? `过载 Overcharge ${g.power.toFixed(0)}s` : "");

    // objective, arrow and progress bar
    const obj = g.objective();
    const dx = obj.x - g.x, dz = obj.z - g.z;
    const sy = Math.sin(camYaw), cy = Math.cos(camYaw);
    const right = dx * cy - dz * sy, forward = -dx * sy - dz * cy;
    setStyle("compass-arrow", "transform", `rotate(${Math.round((Math.atan2(right, forward) * 180) / Math.PI)}deg)`);
    setText("compass-dist", `${Math.round(Math.hypot(dx, dz))} m`);
    let objective = "", progress = -1, progressLabel = "";
    if (g.attuning >= 0) {
        progress = g.attune[g.attuning]!;
        objective = "留在光圈内！Stay inside the ring!";
        progressLabel = `唤醒碎片 Attuning ${Math.round(progress * 100)}%`;
    } else if (g.extractionOpen) {
        if (g.charge > 0) { progress = g.charge; objective = "坚持住！Hold the gate!"; progressLabel = `传送中 Escaping ${Math.round(progress * 100)}%`; }
        else objective = "传送门已开启：冲过去，并留在光圈内 The gate is open: reach it and hold!";
    } else objective = "前往最近的光之碎片（箭头指向它）Head for the nearest shard (follow the arrow)";
    setText("objective", objective);
    show("progress-box", progress >= 0);
    if (progress >= 0) { setText("progress-label", progressLabel); setStyle("progress-fill", "width", `${Math.round(progress * 100)}%`); }

    // damage and low health tint
    const low = g.hp < 30 ? (0.18 + 0.08 * Math.sin(time.elapsed * 6)) * (1 - g.hp / 30) : 0;
    const a = Math.min(0.45, g.hurtFlash * 0.9 + low);
    setStyle("hurt", "background-color", `#ff2010${Math.round(a * 255).toString(16).padStart(2, "0")}`);

    // toast
    toastT = Math.max(0, toastT - dt);
    setText("toast", toastT > 0 ? toastText : "");

    // reticle follows the mouse
    const k = renderer.height / 720;
    setStyle("reticle", "left", `${Math.round(input.mouse.x / k)}dp`);
    setStyle("reticle", "top", `${Math.round(input.mouse.y / k)}dp`);
    show("reticle", mouseSeen && mode === "playing");
    elapsedUi += dt;
}

function handleEvents(events: GameEvent[]): void {
    for (const e of events) {
        stage.onEvent(e, game);
        audio?.event(e, game.world.height(e.x, e.z));
        switch (e.type) {
            case "attune": toast("唤醒碎片… 留在圈内 · Attuning, stay close!"); break;
            case "shard": toast(`碎片 ${e.n} / ${SHARD_COUNT} · Shard secured!  +1000`); break;
            case "open": toast("传送门开启！冲向出口 · The gate is open!", 3.5); break;
            case "kill": if (e.n && e.n > 0 && e.n % 10 === 0) toast(`连击 ${e.n}！ Combo ${e.n}!`, 1.2); break;
            case "pickup": if (e.kind === "power") toast("过载！ Overcharge!", 1.4); break;
            default: break;
        }
    }
}

function showResult(): void {
    const g = game;
    const won = g.state === "won";
    setText("res-title", won ? "胜利 VICTORY" : "失败 DEFEAT");
    $("res-title").style("color", won ? "#ffd86b" : "#ff7a6a");
    setText("res-sub", won ? "你带着光离开了孤岛。You escaped the island with the light." : g.loseReason === "night" ? "黑夜吞没了孤岛。The night swallowed the island." : "黑暗生物击倒了你。The shadows brought you down.");
    setText("res-score", g.finalScore.toLocaleString("en-US"));
    setText("res-time", fmtTime(g.time));
    setText("res-shards", `${g.shardsCollected} / ${SHARD_COUNT}`);
    setText("res-kills", g.kills);
    setText("res-combo", g.bestCombo);
    setText("res-acc", `${Math.round(g.accuracy * 100)}%`);
    setText("res-seed", seed);
    const record = g.finalScore > best;
    if (record) { best = g.finalScore; try { saves.write("best", { score: best }); } catch { /* the score is only not saved */ } }
    setText("res-best", record ? "新纪录！ New best score!" : `最高分 Best: ${best.toLocaleString("en-US")}`);
    mode = "result";
    showScreens();
}

// ---- the frame -----------------------------------------------------------------------------------------------------------------------------

showScreens();
setText("seed", titleSeed);
setText("best", best.toLocaleString("en-US"));
if (sim.active) mode = "playing";

// `view=golden` runs a short scripted round on its own (used by the golden picture and `nova package --verify`: the packaged game cannot read replay files).
const demo = renderConfig.view === "golden" || renderConfig.view === "tour";
const tour = renderConfig.view === "tour";
let demoFrame = 0;

onFrame((rawDt) => {
    const dt = Math.min(rawDt, 0.1);
    if (demo) {
        demoFrame++;
        if (demoFrame === 5 && mode === "title") beginRound(1);
        if (tour && demoFrame === 450 && mode === "playing") {
            // jump ahead to the end of the round: ten shards, the gate open and the player standing in it
            game.shardsCollected = SHARD_COUNT; game.extractionOpen = true;
            game.x = game.world.extraction.x + 1; game.z = game.world.extraction.z + 1;
        }
        if (demoFrame === 30 && mode === "playing") { game.x = game.world.shards[0]!.x + 3.5; game.z = game.world.shards[0]!.z + 6; game.spawnT = 0; }
    }

    if (sim.active) {
        for (let i = 0; i < 6 && game.state === "playing"; i++) game.step(DT, bot!.controls());
        if (game.state !== "playing" || game.time > TIME_LIMIT) {
            sim.report({ won: game.state === "won", time: game.time, shards: game.shardsCollected, kills: game.kills, score: game.finalScore, hp: game.hp });
            sim.finish();
        }
        return;
    }

    // title input
    if (mode === "title") {
        if (input.wasPressed("Return") || input.wasPressed("Space")) { sound("click"); beginRound(titleSeed); }
        if (input.wasPressed("R")) { titleSeed = randomSeed(); sound("tick"); }
        if (input.wasPressed("Right")) { titleSeed = (titleSeed % 99999) + 1; sound("tick"); }
        if (input.wasPressed("Left")) { titleSeed = ((titleSeed + 99997) % 99999) + 1; sound("tick"); }
        setText("seed", titleSeed);
        setText("best", best.toLocaleString("en-US"));
    } else if (mode === "loading") {
        // the loading card has been shown for a frame: build the island now
        if (pendingSeed !== null) { const s = pendingSeed; pendingSeed = null; rebuild(s); }
    } else if (mode === "paused") {
        if (input.wasPressed("Escape") || input.wasPressed("Return")) { mode = "playing"; showScreens(); sound("click"); }
        else if (input.wasPressed("R")) beginRound(seed);
        else if (input.wasPressed("T")) goTitle();
        setText("pause-seed", seed);
    } else if (mode === "result") {
        if (input.wasPressed("Return") || input.wasPressed("R")) beginRound(seed);
        else if (input.wasPressed("N")) beginRound(randomSeed());
        else if (input.wasPressed("T") || input.wasPressed("Escape")) goTitle();
    } else if (mode === "playing") {
        if (input.wasPressed("Escape")) { mode = "paused"; showScreens(); sound("click"); }
    }

    // simulation: fixed 60 Hz steps
    if (mode === "playing") {
        accumulator += dt;
        let steps = 0;
        while (accumulator >= DT - 1e-9 && steps < 5) {
            game.step(DT, readControls());
            accumulator -= DT;
            steps++;
            handleEvents(game.events);
            game.events = [];
        }
        if (steps === 5) accumulator = 0;
        if (game.state !== "playing") { mode = "ending"; endingT = 0; }
    } else if (mode === "ending") {
        endingT += dt;
        if (endingT > (game.state === "won" ? 2.4 : 1.8)) showResult();
    }

    if (mode === "playing" || mode === "paused" || mode === "ending") updateHud(dt);
    stage.update(game, mode === "paused" ? 0 : dt, camera);
    updateCamera(mode === "paused" ? 0 : dt);
    updateSky();

    if (audio) {
        const intensity = mode === "playing" || mode === "ending" ? Math.min(1, game.threat / 9 + game.enemies.length / 40) : 0;
        audio.setMusic(intensity, mode === "paused" ? 0.35 : mode === "title" || mode === "result" ? 0.8 : 1);
        audio.update();
    }
    ui.frame(rawDt);
    renderer.render(scene, camera);
});

void isDeterministic; void NO_CONTROLS; void elapsedUi;
