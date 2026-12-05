// 2D platformer starter: tiles, a running and jumping player, coins, enemies you can stomp, a flag. Orthographic camera, flat colours.
// The rules are in game.ts (no rendering, so tests and `nova sim` run them).
//   A/D or arrows move · Space or W jump · R restart
import {
    AudioSystem, BoxGeometry, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Color, OrthographicCamera, Renderer, Scene, UI, input, onFixedUpdate,
    onFrame, registerState, sim, time,
} from "nova";
import { Game, type Controls } from "./game";

const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0x6fb4e8);
const VIEW_HEIGHT = 11;
const aspect = renderer.width / renderer.height;
const camera = new OrthographicCamera(-VIEW_HEIGHT * aspect / 2, VIEW_HEIGHT * aspect / 2, VIEW_HEIGHT / 2, -VIEW_HEIGHT / 2, -10, 10);

let game = new Game();
(globalThis as unknown as { game: Game }).game = game;   // reachable from `nova ctl eval` and replay checks
registerState("game", () => game.snapshot());

const box = new BoxGeometry(1, 1, 0.2);
const flat = (color: number): MeshBasicMaterial => new MeshBasicMaterial({ color });
const tileCount = game.solid.reduce((n, v) => n + v, 0);
const tiles = new InstancedMesh(box, flat(0x6b5b4b), tileCount);
const m = new Matrix4();
let i = 0;
for (let y = 0; y < game.height; y++) for (let x = 0; x < game.width; x++) if (game.solid[y * game.width + x]) tiles.setMatrixAt(i++, m.makeTranslation(x + 0.5, y + 0.5, 0));
tiles.instanceMatrixNeedsUpdate = true;
scene.add(tiles);

const coinMeshes = new Map<number, Mesh>();
for (const c of game.coins) {
    const mesh = new Mesh(new BoxGeometry(0.4, 0.4, 0.1), flat(0xffd23c));
    mesh.position.set((c % game.width) + 0.5, Math.floor(c / game.width) + 0.5, 0.1);
    scene.add(mesh);
    coinMeshes.set(c, mesh);
}
const enemyMeshes = game.enemies.map(() => {
    const mesh = new Mesh(new BoxGeometry(0.7, 0.7, 0.2), flat(0xc0404a));
    scene.add(mesh);
    return mesh;
});
const player = new Mesh(new BoxGeometry(0.7, 0.9, 0.2), flat(0x4aa3ff));
scene.add(player);
const flag = new Mesh(new BoxGeometry(0.2, 1.6, 0.1), flat(0x7be06a));
flag.position.set(game.goal.x, game.goal.y + 0.8, 0.1);
scene.add(flag);

const ui = new UI(renderer, { scale: renderer.height / 720 });
ui.loadDefaultFonts();
const hud = ui.loadFile("ui/hud.rml");
const audio = new AudioSystem();
const sounds: Record<string, ReturnType<AudioSystem["createTone"]>> = {
    jump: audio.createTone(520, 0.08), coin: audio.createTone(880, 0.1), stomp: audio.createTone(200, 0.12), hurt: audio.createTone(110, 0.3),
    win: audio.createTone(660, 0.5),
};

onFixedUpdate((dt) => {
    if (input.wasPressed("R")) game = new Game();
    const controls: Controls = {
        move: (input.isDown("D") || input.isDown("Right") ? 1 : 0) - (input.isDown("A") || input.isDown("Left") ? 1 : 0),
        jump: input.isDown("Space") || input.isDown("W") || input.isDown("Up"),
    };
    game.step(dt, controls);
    for (const e of game.events) { const s = sounds[e]; if (s) audio.play(s, { volume: 0.4 }); }
    if (game.state !== "playing") {
        sim.report({ state: game.state, score: game.score, time: Math.round(game.elapsed * 10) / 10 });
        sim.finish();   // ends a `nova sim` run; does nothing otherwise
    }
});

onFrame(() => {
    player.position.set(game.x, game.y + 0.45, 0.2);
    for (const [id, mesh] of coinMeshes) mesh.visible = game.coins.has(id);
    game.enemies.forEach((e, k) => { const mesh = enemyMeshes[k]!; mesh.visible = e.alive; mesh.position.set(e.x, e.y + 0.35, 0.1); });
    const half = VIEW_HEIGHT * aspect / 2;
    const cx = Math.min(game.width - half, Math.max(half, game.x));
    camera.position.set(cx, VIEW_HEIGHT / 2 - 1, 5);
    hud.element("score").text = game.score;
    hud.element("lives").text = game.lives;
    hud.element("banner").text = game.state === "won" ? "过关 You win!" : game.state === "lost" ? "失败 Game over (R)" : "";
    ui.frame(time.delta);
    audio.update();
    renderer.render(scene, camera);
});
