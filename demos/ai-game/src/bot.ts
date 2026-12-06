// A simple autopilot: walks to the objective along a path around the obstacles, shoots the nearest enemy, dashes away from threats and uses
// the nova blast. The tests use it to play whole rounds, and `nova sim` uses it to measure balance (win rate, round length).
import { NO_CONTROLS, type Controls, type Game } from "./game";
import { WORLD_RADIUS } from "./world";

const CELL = 1;
const N = Math.ceil((2 * WORLD_RADIUS) / CELL) + 2;
const HALF = N / 2;

/** Distance (in cells) to a goal over the free ground, by breadth first search. */
class Field {
    readonly dist = new Int32Array(N * N).fill(-1);
    constructor(g: Game, gx: number, gz: number, reach: number) {
        const free = new Uint8Array(N * N);
        for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
            const x = (i - HALF + 0.5) * CELL, z = (j - HALF + 0.5) * CELL;
            let ok = Math.hypot(x, z) < WORLD_RADIUS - 2.5;
            if (ok) g.world.near(x, z, 3, (o) => { if (Math.hypot(x - o.x, z - o.z) < o.r + 0.7) ok = false; });
            free[j * N + i] = ok ? 1 : 0;
        }
        const queue: number[] = [];
        for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
            const x = (i - HALF + 0.5) * CELL, z = (j - HALF + 0.5) * CELL;
            if (free[j * N + i] && Math.hypot(x - gx, z - gz) < reach) { this.dist[j * N + i] = 0; queue.push(j * N + i); }
        }
        for (let head = 0; head < queue.length; head++) {
            const k = queue[head]!, i = k % N, j = (k / N) | 0, d = this.dist[k]!;
            for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
                if (!di && !dj) continue;
                const ni = i + di, nj = j + dj;
                if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
                const nk = nj * N + ni;
                if (!free[nk] || this.dist[nk] >= 0) continue;
                if (di && dj && (!free[j * N + ni] || !free[nj * N + i])) continue;
                this.dist[nk] = d + 1;
                queue.push(nk);
            }
        }
    }
    /** Direction (x, z) of steepest descent from a world position, looking a few cells ahead. */
    direction(x: number, z: number): [number, number] | null {
        let i = Math.floor(x / CELL + HALF), j = Math.floor(z / CELL + HALF);
        if (i < 1 || j < 1 || i >= N - 1 || j >= N - 1) return null;
        for (let step = 0; step < 3; step++) {
            let best = this.dist[j * N + i]!, bi = i, bj = j;
            for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
                const ni = i + di, nj = j + dj;
                if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
                const d = this.dist[nj * N + ni]!;
                if (d >= 0 && (best < 0 || d < best)) { best = d; bi = ni; bj = nj; }
            }
            if (bi === i && bj === j) break;
            i = bi; j = bj;
        }
        const tx = (i - HALF + 0.5) * CELL - x, tz = (j - HALF + 0.5) * CELL - z, l = Math.hypot(tx, tz);
        return l < 0.05 ? null : [tx / l, tz / l];
    }
}

export class Bot {
    private field: Field | null = null;
    private fieldKey = "";
    /** `skill` 0..1 scales how far it shoots and whether it dashes away. */
    constructor(private g: Game, readonly skill = 1) {}

    /** Plays another game (a new round). */
    reset(g: Game): void { this.g = g; this.field = null; this.fieldKey = ""; }

    controls(): Controls {
        const g = this.g;
        const c: Controls = { ...NO_CONTROLS };
        let target: { x: number; z: number; d: number } | null = null;
        let close = 0, veryClose = 0;
        for (const e of g.enemies) {
            const d = Math.hypot(e.x - g.x, e.z - g.z);
            if (d < 7) close++;
            if (d < 2.6 + e.r) veryClose++;
            if (!target || d < target.d) target = { x: e.x, z: e.z, d };
        }
        const goal = g.objective();
        const key = `${goal.x.toFixed(1)},${goal.z.toFixed(1)}`;
        if (key !== this.fieldKey) {
            this.fieldKey = key;
            this.field = new Field(g, goal.x, goal.z, g.nearestShard() >= 0 ? 2.2 : 1.8);
        }
        const gd = Math.hypot(goal.x - g.x, goal.z - g.z);
        const attuning = g.attuning >= 0;
        const holding = (g.extractionOpen && g.nearestShard() < 0 && gd < 1.8) || (attuning && gd < 3.2);
        if (attuning && gd < 3.2 && this.skill > 0.5) {
            // circle the shard while it attunes, and move away from the closest enemy
            const t = g.time * 1.3;
            c.moveX = Math.cos(t);
            c.moveZ = Math.sin(t);
            if (gd > 2.6) { c.moveX += ((goal.x - g.x) / gd) * 0.8; c.moveZ += ((goal.z - g.z) / gd) * 0.8; }
        }
        if (!holding) {
            const dir = this.field!.direction(g.x, g.z);
            if (dir) { c.moveX = dir[0]; c.moveZ = dir[1]; }
            else if (gd > 0.1) { c.moveX = (goal.x - g.x) / gd; c.moveZ = (goal.z - g.z) / gd; }
        }
        if (target) {
            c.aim = Math.atan2(target.x - g.x, target.z - g.z);
            c.fire = target.d < 22 * (0.6 + 0.4 * this.skill);
        } else {
            c.aim = Math.atan2(c.moveX, c.moveZ);
        }
        if (close >= 3 || (g.hp < 40 && close >= 1)) c.nova = true;
        if (veryClose > 0 && this.skill > 0.3) c.dash = true;
        // while enemies press right on top of us, step away from the closest one
        if (target && target.d < 3.0 && !attuning) {
            const bx = g.x - target.x, bz = g.z - target.z, bl = Math.hypot(bx, bz) || 1;
            c.moveX = c.moveX * 0.6 + (bx / bl) * 0.6;
            c.moveZ = c.moveZ * 0.6 + (bz / bl) * 0.6;
        }
        return c;
    }
}

/** One-off controls for the current step (builds the path field on first use; keep one `Bot` for a whole round instead). */
export function botControls(g: Game, skill = 1): Controls {
    let bot = cache.get(g);
    if (!bot || bot.skill !== skill) { bot = { bot: new Bot(g, skill), skill }; cache.set(g, bot); }
    return bot.bot.controls();
}
const cache = new WeakMap<Game, { bot: Bot; skill: number }>();
