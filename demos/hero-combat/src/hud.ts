// The heads-up display (nova/ui, RmlUi): health, stamina, score and kills, the combo counter, the lock marker, a health bar above every enemy that matters,
// the damage flash, banners, and the pause menu. Text is Chinese and English together (the default fonts have both). Only values that changed are written.
import type { PerspectiveCamera, UI, UIDocument } from "nova";
import { ENEMY_TYPES, HERO_MAX_HP, STAMINA_MAX } from "./game";
import type { Game } from "./game";
import type { EnemyView } from "./enemies";

const NAMES = { grunt: "士兵 GRUNT", brute: "重甲 BRUTE", drone: "无人机 DRONE" } as const;

/** World point to pixel; null when it is behind the camera. */
export function project(camera: PerspectiveCamera, p: [number, number, number], width: number, height: number): [number, number, number] | null {
    const e = camera.matrixWorldInverse.elements;
    const vx = e[0]! * p[0] + e[4]! * p[1] + e[8]! * p[2] + e[12]!;
    const vy = e[1]! * p[0] + e[5]! * p[1] + e[9]! * p[2] + e[13]!;
    const vz = e[2]! * p[0] + e[6]! * p[1] + e[10]! * p[2] + e[14]!;
    if (vz > -0.1) return null;
    const f = 1 / Math.tan((camera.fov * Math.PI) / 360);
    const nx = (vx * f) / camera.aspect / -vz, ny = (vy * f) / -vz;
    return [(nx * 0.5 + 0.5) * width, (0.5 - ny * 0.5) * height, -vz];
}

export class Hud {
    readonly hud: UIDocument;
    readonly pause: UIDocument;
    private readonly cache = new Map<string, string>();
    private ghost = 1;
    private hurt = 0;
    private toastT = 0;
    private lastHp = HERO_MAX_HP;
    private paused = false;
    onResume: () => void = () => {};
    onRestart: () => void = () => {};

    constructor(private readonly ui: UI) {
        this.hud = ui.loadFile("ui/hud.rml");
        this.pause = ui.loadFile("ui/pause.rml");
        this.pause.hide();
        this.pause.on("click", "resume", () => this.onResume());
        this.pause.on("click", "restart", () => this.onRestart());
    }

    private set(id: string, text: string): void {
        if (this.cache.get(`t:${id}`) === text) return;
        this.cache.set(`t:${id}`, text);
        this.hud.element(id).text = text;
    }

    private style(id: string, prop: string, value: string): void {
        const k = `s:${id}:${prop}`;
        if (this.cache.get(k) === value) return;
        this.cache.set(k, value);
        this.hud.element(id).style(prop, value);
    }

    setPaused(paused: boolean): void {
        if (paused === this.paused) return;
        this.paused = paused;
        if (paused) this.pause.show(); else this.pause.hide();
    }

    toast(text: string, seconds = 2.2): void { this.set("toast", text); this.toastT = seconds; }

    /** A hit on the hero: the red flash of the screen edge. */
    flash(): void { this.hurt = 1; }

    update(game: Game, camera: PerspectiveCamera, views: EnemyView[], dt: number): void {
        const hero = game.hero;
        const scale = this.ui.scale, W = this.ui.width, H = this.ui.height;
        // vitals
        const hp = Math.max(0, hero.hp) / HERO_MAX_HP;
        if (hero.hp < this.lastHp) this.hurt = Math.min(1, this.hurt + 0.5);
        this.lastHp = hero.hp;
        this.ghost = hp >= this.ghost ? hp : Math.max(hp, this.ghost - dt * 0.35);
        this.style("hpfill", "width", `${(hp * 100).toFixed(1)}%`);
        this.style("hpghost", "width", `${(this.ghost * 100).toFixed(1)}%`);
        this.set("hptext", `${Math.ceil(Math.max(0, hero.hp))}`);
        const sp = hero.stamina / STAMINA_MAX;
        this.style("spfill", "width", `${(sp * 100).toFixed(1)}%`);
        this.style("spfill", "background-color", sp < 0.25 ? "#e0a030" : "#7bd06a");
        this.set("score", `${game.score}`);
        this.set("kills", `击败 Kills ${game.kills} / ${game.enemies.length}`);
        // combo
        const showCombo = game.combo >= 2 && game.comboTimer > 0;
        this.style("combo", "opacity", showCombo ? "1" : "0");
        if (showCombo) {
            this.set("combon", `${game.combo}`);
            this.style("combof", "width", `${Math.min(100, (game.comboTimer / 3) * 100).toFixed(0)}%`);
        }
        // damage flash
        this.hurt = Math.max(0, this.hurt - dt * 1.6);
        this.style("hurt", "background-color", `rgba(192,20,20,${(this.hurt * 0.38).toFixed(2)})`);
        // toast and banner
        if (this.toastT > 0) { this.toastT -= dt; if (this.toastT <= 0) this.set("toast", ""); }
        if (game.state === "won") { this.set("banner", "胜利 VICTORY"); this.set("sub", `分数 Score ${game.score} · 最高连击 Best combo ${game.bestCombo} · 按 R 再来一次 Press R to play again`); }
        else if (game.state === "lost") { this.set("banner", "倒下了 DEFEATED"); this.set("sub", `击败 ${game.kills} 个敌人 · 按 R 重新开始 Press R to restart`); }
        else { this.set("banner", ""); this.set("sub", ""); }
        // lock marker and enemy bars (positions are in dp)
        const locked = game.lockedEnemy;
        let lockShown = false;
        views.forEach((v, i) => {
            const e = v.enemy;
            const id = `eb${i}`;
            let shown = false;
            if (e.state !== "dead" && i < 7) {
                const T = ENEMY_TYPES[e.kind];
                const head = v.headPosition();
                const s = project(camera, [head[0], head[1] + 0.35, head[2]], W, H);
                const near = Math.hypot(e.x - game.position[0], e.z - game.position[1]);
                if (s && near < 30 && (e === locked || e.hp < T.hp || e.state === "attack" || near < 9)) {
                    shown = true;
                    this.style(id, "display", "block");
                    this.style(id, "left", `${(s[0] / scale - 48).toFixed(0)}dp`);
                    this.style(id, "top", `${(s[1] / scale - 24).toFixed(0)}dp`);
                    this.set(`ebn${i}`, NAMES[e.kind]);
                    this.style(`ebf${i}`, "width", `${(Math.max(0, e.hp) / T.hp * 100).toFixed(0)}%`);
                }
                if (e === locked) {
                    const b = v.bodyPosition();
                    const m = project(camera, b, W, H);
                    if (m) {
                        lockShown = true;
                        this.style("lock", "display", "block");
                        this.style("lock", "left", `${(m[0] / scale - 19).toFixed(0)}dp`);
                        this.style("lock", "top", `${(m[1] / scale - 19).toFixed(0)}dp`);
                    }
                }
            }
            if (!shown) this.style(id, "display", "none");
        });
        if (!lockShown) this.style("lock", "display", "none");
    }
}
