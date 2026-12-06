// A simple player that fights the arena by itself: it runs to the nearest enemy, locks on, strikes in combos, throws in a heavy blow now and then and rolls away
// from attacks. It plays through the same `Controls` as a person does. `nova run <project> view=autoplay` shows it (golden picture, shader recording of the
// package, benchmark); the camera is the normal camera rig, so the picture is the game's own.
import type { CameraRig } from "./camera";
import { NO_CONTROLS } from "./game";
import type { Controls, Game } from "./game";

export class Bot {
    private frame = 0;
    private nextAttack = 0;
    private lastDodge = -100;
    private lastLock = -100;
    private heavyCount = 0;

    constructor(private readonly game: Game, private readonly cam: CameraRig) {}

    next(): Controls {
        const game = this.game, f = this.frame++;
        const c: Controls = { ...NO_CONTROLS, yaw: this.cam.yaw };
        if (game.state !== "playing") return c;
        let best: (typeof game.enemies)[number] | null = null, bd = 1e9;
        for (const e of game.enemies) {
            if (e.state === "dead") continue;
            const d = Math.hypot(e.x - game.position[0], e.z - game.position[1]);
            if (d < bd) { bd = d; best = e; }
        }
        if (!best) return c;
        const dx = best.x - game.position[0], dz = best.z - game.position[1];
        const yaw = this.cam.yaw;
        const fw = (dx * Math.sin(yaw) + dz * Math.cos(yaw)) / (bd || 1), rt = (dx * -Math.cos(yaw) + dz * Math.sin(yaw)) / (bd || 1);
        if (bd > 2.2) {
            c.moveZ = fw > 0.35 ? 1 : fw < -0.35 ? -1 : 0;
            c.moveX = rt > 0.35 ? 1 : rt < -0.35 ? -1 : 0;
            c.run = bd > 5;
        }
        if (bd < 12 && game.hero.lock < 0 && f - this.lastLock > 90) { c.lock = true; this.lastLock = f; }
        if (bd < 2.5 && f >= this.nextAttack && game.hero.mode === "free") {
            if (this.heavyCount % 6 === 5) c.heavy = true; else c.light = true;
            this.heavyCount++;
            this.nextAttack = f + (c.heavy ? 60 : 20);
        }
        if (game.hero.mode === "light" && f >= this.nextAttack - 8 && bd < 2.5 && game.hero.stamina > 20) { c.light = true; this.nextAttack = f + 20; }
        const threat = game.enemies.some((e) => e.state === "attack" && e.t > 0.25 && Math.hypot(e.x - game.position[0], e.z - game.position[1]) < 3.2);
        if (threat && f - this.lastDodge > 100 && game.hero.stamina > 25 && game.hero.mode !== "dodge") { c.dodge = true; this.lastDodge = f; c.moveX = c.moveX || 1; }
        return c;
    }
}
