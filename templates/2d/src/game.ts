// A small platformer without rendering: tiles, a player that runs and jumps, coins, patrolling enemies you can stomp, and a goal flag.
// Plain numbers, no physics engine: it is easy to read and deterministic by construction. Tests, replays and `nova sim` run this code.
//   '#' solid tile   'c' coin   'e' enemy   'g' goal   'p' player start   '.' empty   (top row first, one character = 1 m)
export const LEVEL = [
    "........................................",
    "............................ccc......g..",
    "..........................#####.#######.",
    "...........ccc.....cc...................",
    "...........#####.....###................",
    "..p......e.......................e......",
    "######################...###############",
    "######################...###############",
];

export interface Controls {
    /** -1 (left) .. 1 (right). */
    move: number;
    jump: boolean;
}

export const NO_CONTROLS: Controls = { move: 0, jump: false };

export interface Enemy {
    x: number;
    y: number;
    dir: number;
    alive: boolean;
}

export type GameState = "playing" | "won" | "lost";

export const GRAVITY = 30;
export const RUN_SPEED = 6;
export const JUMP_SPEED = 11.5;
const ENEMY_SPEED = 1.5;
const HALF_WIDTH = 0.35;
const HEIGHT = 0.9;

export class Game {
    readonly width = LEVEL[0]!.length;
    readonly height = LEVEL.length;
    /** Solid tiles, indexed [y * width + x], y = 0 at the bottom. */
    readonly solid = new Uint8Array(this.width * this.height);
    readonly coins = new Set<number>();
    readonly enemies: Enemy[] = [];
    goal = { x: 0, y: 0 };
    start = { x: 0, y: 0 };
    /** Feet position of the player in metres, and velocity in m/s. */
    x = 0;
    y = 0;
    vx = 0;
    vy = 0;
    onGround = false;
    score = 0;
    lives = 3;
    state: GameState = "playing";
    elapsed = 0;
    /** Set for one step: "jump", "coin", "stomp", "hurt", "win". */
    events: string[] = [];

    constructor() {
        LEVEL.forEach((row, r) => {
            const y = this.height - 1 - r;
            [...row].forEach((c, x) => {
                if (c === "#") this.solid[y * this.width + x] = 1;
                else if (c === "c") this.coins.add(y * this.width + x);
                else if (c === "e") this.enemies.push({ x: x + 0.5, y, dir: -1, alive: true });
                else if (c === "g") this.goal = { x: x + 0.5, y };
                else if (c === "p") this.start = { x: x + 0.5, y };
            });
        });
        this.respawn();
    }

    isSolid(x: number, y: number): boolean {
        if (x < 0 || x >= this.width) return true;   // the level is closed on the left and right
        if (y < 0 || y >= this.height) return false;
        return this.solid[y * this.width + x] === 1;
    }

    private respawn(): void {
        this.x = this.start.x;
        this.y = this.start.y;
        this.vx = this.vy = 0;
    }

    /** True when the box (centre x, feet y, half width, height) overlaps a solid tile. */
    private blocked(x: number, y: number): boolean {
        for (let tx = Math.floor(x - HALF_WIDTH); tx <= Math.floor(x + HALF_WIDTH); tx++)
            for (let ty = Math.floor(y); ty <= Math.floor(y + HEIGHT); ty++)
                if (this.isSolid(tx, ty)) return true;
        return false;
    }

    step(dt: number, controls: Controls): void {
        this.events = [];
        if (this.state !== "playing") controls = NO_CONTROLS;
        else this.elapsed += dt;
        this.vx = controls.move * RUN_SPEED;
        if (controls.jump && this.onGround) { this.vy = JUMP_SPEED; this.events.push("jump"); }
        this.vy -= GRAVITY * dt;

        // Move one axis at a time in small steps so that nothing tunnels through a tile.
        const moveAxis = (dx: number, dy: number): boolean => {
            const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 0.1));
            for (let i = 0; i < n; i++) {
                if (this.blocked(this.x + dx / n, this.y + dy / n)) return true;
                this.x += dx / n;
                this.y += dy / n;
            }
            return false;
        };
        moveAxis(this.vx * dt, 0);
        const hitY = moveAxis(0, this.vy * dt);
        this.onGround = hitY && this.vy < 0;
        if (hitY) this.vy = 0;

        if (this.state === "playing") {
            const cx = Math.floor(this.x), cy = Math.floor(this.y + HEIGHT / 2);
            const coin = cy * this.width + cx;
            if (this.coins.delete(coin)) { this.score += 10; this.events.push("coin"); }
            for (const e of this.enemies) {
                if (!e.alive) continue;
                const ahead = Math.floor(e.x + e.dir * 0.6);
                if (this.isSolid(ahead, Math.floor(e.y)) || !this.isSolid(ahead, Math.floor(e.y) - 1)) e.dir = -e.dir;
                e.x += e.dir * ENEMY_SPEED * dt;
                if (Math.abs(e.x - this.x) < HALF_WIDTH + 0.35 && this.y < e.y + 0.8 && this.y + HEIGHT > e.y) {
                    if (this.vy < 0 && this.y > e.y + 0.3) { e.alive = false; this.vy = JUMP_SPEED * 0.6; this.score += 50; this.events.push("stomp"); }
                    else this.hurt();
                }
            }
            if (this.y < -3) this.hurt();
            if (Math.abs(this.x - this.goal.x) < 0.6 && Math.abs(this.y - this.goal.y) < 1.2) { this.state = "won"; this.score += 100; this.events.push("win"); }
        }
    }

    private hurt(): void {
        this.events.push("hurt");
        if (--this.lives <= 0) this.state = "lost";
        this.respawn();
    }

    snapshot(): Record<string, unknown> {
        const r = (n: number): number => Math.round(n * 1000) / 1000;
        return {
            state: this.state, score: this.score, lives: this.lives, x: r(this.x), y: r(this.y), coins: this.coins.size,
            enemies: this.enemies.map((e) => (e.alive ? r(e.x) : null)),
        };
    }
}
