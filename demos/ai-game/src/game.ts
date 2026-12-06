// The rules of "Lumen Scavenger" (拾光者) without any rendering: a hunter with a lantern gun collects ten light shards on a dusk island while
// shadow creatures swarm in, then reaches the extraction gate. Tests, replays and `nova sim` run this same code; main.ts only shows it.
//
// All randomness comes from the game's own generator (seeded with the level seed), so the same seed and the same inputs always give the
// same game. Time is stepped in fixed 1/60 s steps.
import { Random } from "nova";
import { SHARD_COUNT, WORLD_RADIUS, generateWorld, type World } from "./world";

export const DT = 1 / 60;
/** The night swallows the island after this many seconds (the round is lost). */
export const TIME_LIMIT = 600;
export const PLAYER_RADIUS = 0.45;
export const PLAYER_SPEED = 7;
export const MAX_HP = 100;
export const NOVA_RADIUS = 7.5;
export const EXTRACTION_RADIUS = 4.6;
export const EXTRACTION_TIME = 8;
/** A shard is attuned by standing within this distance (m) of it for several seconds. */
export const ATTUNE_RADIUS = 4.5;

export type EnemyKind = "wisp" | "brute" | "spitter";
export type GameState = "playing" | "won" | "lost";

/** What the player asks for in one step. `move` is a world-space vector (length <= 1), `aim` the shooting direction as a yaw: (sin, cos). */
export interface Controls {
    moveX: number;
    moveZ: number;
    aim: number;
    fire: boolean;
    dash: boolean;
    nova: boolean;
}
export const NO_CONTROLS: Controls = { moveX: 0, moveZ: 0, aim: 0, fire: false, dash: false, nova: false };

export interface Enemy {
    id: number; kind: EnemyKind;
    x: number; z: number; vx: number; vz: number;
    /** Knock back velocity (decays). */
    kx: number; kz: number;
    hp: number; maxHp: number; r: number; speed: number;
    cd: number; age: number; flash: number;
}
export interface Bolt { id: number; x: number; z: number; vx: number; vz: number; life: number; dmg: number; friendly: boolean; r: number }
export interface Pickup { id: number; kind: "heart" | "power"; x: number; z: number; age: number }

export type EventType =
    | "shot" | "enemyShot" | "hit" | "kill" | "hurt" | "dash" | "nova" | "attune" | "shard" | "pickup" | "impact" | "explode" | "spawn" | "open" | "win" | "lose" | "drop" | "ready";
export interface GameEvent { type: EventType; x: number; z: number; kind?: string; n?: number }

const ENEMY_STATS: Record<EnemyKind, { hp: number; r: number; speed: number; score: number }> = {
    wisp: { hp: 2, r: 0.5, speed: 5.0, score: 10 },
    brute: { hp: 12, r: 1.15, speed: 3.2, score: 120 },
    spitter: { hp: 4, r: 0.6, speed: 3.6, score: 40 },
};

export interface GameOptions {
    seed: number;
    /** False turns the enemy director off (tests of movement and the win condition). Default true. */
    spawns?: boolean;
}

export class Game {
    readonly seed: number;
    readonly world: World;
    readonly rng: Random;
    state: GameState = "playing";
    loseReason: "slain" | "night" | "" = "";
    time = 0;
    spawns: boolean;

    // player
    x: number; z: number; vx = 0; vz = 0;
    hp = MAX_HP;
    aim = 0;
    /** Facing used by the shown character (the last movement or aim direction). */
    moving = false;
    dashT = 0; dashCd = 0; novaCd = 0; fireCd = 0; invuln = 0; power = 0; hurtFlash = 0;
    private dashDx = 0; private dashDz = 0;

    // progress
    shardsTaken: boolean[] = [];
    /** Attunement progress 0..1 of every shard. */
    attune: number[] = [];
    shardsCollected = 0;
    extractionOpen = false;
    /** 0..1 while the player stands in the gate. */
    charge = 0;
    score = 0; kills = 0; combo = 0; comboT = 0; bestCombo = 0;
    shots = 0; hits = 0;
    /** Added to `score` when the round is won. */
    bonus = 0;

    enemies: Enemy[] = [];
    bolts: Bolt[] = [];
    pickups: Pickup[] = [];
    /** What happened in the last step(s); the caller clears it after reading. */
    events: GameEvent[] = [];

    private nextId = 1;
    private sinceHurt = 0;
    spawnT = 7;
    private extractionOpenedAt = 0;

    constructor(options: GameOptions) {
        this.seed = options.seed;
        this.spawns = options.spawns ?? true;
        this.world = generateWorld(options.seed);
        this.rng = new Random((Math.imul(options.seed | 0, 0x9e3779b1) ^ 0xa5a5a5a5) >>> 0);
        this.x = this.world.spawn.x;
        this.z = this.world.spawn.z;
        // look toward the middle of the island
        this.aim = Math.atan2(-this.x, -this.z);
        this.shardsTaken = this.world.shards.map(() => false);
        this.attune = this.world.shards.map(() => 0);
    }

    /** Seconds the next shard needs to be attuned: a little longer with every shard taken. */
    get attuneTime(): number { return 12 + 1.2 * this.shardsCollected; }
    /** Index of the shard being attuned now (the one the hunter stands next to), or -1. */
    get attuning(): number {
        let best = -1, bd = ATTUNE_RADIUS;
        this.world.shards.forEach((s, i) => {
            if (this.shardsTaken[i]) return;
            const d = Math.hypot(s.x - this.x, s.z - this.z);
            if (d < bd) { bd = d; best = i; }
        });
        return best;
    }

    // ---- derived values ------------------------------------------------------------------------------------------------------

    /** Pressure of the island: rises with time and with every shard taken. Drives spawn rate, enemy mix, speed and toughness. */
    get threat(): number {
        return this.time / 100 + this.shardsCollected * 0.5 + (this.extractionOpen ? 1.5 : 0) + (this.charge > 0 ? 2 : 0) + (this.attuning >= 0 ? 0.8 : 0);
    }
    get multiplier(): number { return Math.min(5, 1 + Math.floor(this.combo / 5) * 0.5); }
    get timeLeft(): number { return Math.max(0, TIME_LIMIT - this.time); }
    get fireInterval(): number { return (this.power > 0 ? 0.09 : 0.17) * (1 - 0.04 * this.shardsCollected); }
    get boltDamage(): number { return 1 + 0.15 * this.shardsCollected; }
    get novaCooldown(): number { return 10 - 0.5 * this.shardsCollected; }
    get finalScore(): number { return this.score + this.bonus; }
    get accuracy(): number { return this.shots ? this.hits / this.shots : 0; }
    /** Index of the nearest shard that is still there, or -1. */
    nearestShard(): number {
        let best = -1, bd = Infinity;
        this.world.shards.forEach((s, i) => {
            if (this.shardsTaken[i]) return;
            const d = Math.hypot(s.x - this.x, s.z - this.z);
            if (d < bd) { bd = d; best = i; }
        });
        return best;
    }
    /** The place to walk to next: the nearest shard, or the gate when all shards are taken. */
    objective(): { x: number; z: number } {
        const i = this.nearestShard();
        return i >= 0 ? this.world.shards[i]! : this.world.extraction;
    }

    private emit(type: EventType, x: number, z: number, kind?: string, n?: number): void {
        const e: GameEvent = { type, x, z };
        if (kind !== undefined) e.kind = kind;
        if (n !== undefined) e.n = n;
        this.events.push(e);
    }

    // ---- collision -----------------------------------------------------------------------------------------------------------

    /** Pushes a circle out of the obstacles and back inside the island. Returns the corrected position through `out`. */
    private resolve(out: { x: number; z: number }, r: number): void {
        for (let pass = 0; pass < 2; pass++) {
            this.world.near(out.x, out.z, r + 1.6, (o) => {
                const dx = out.x - o.x, dz = out.z - o.z, min = r + o.r;
                const d2 = dx * dx + dz * dz;
                if (d2 >= min * min) return;
                const d = Math.sqrt(d2);
                if (d < 1e-5) { out.x += min; return; }
                out.x = o.x + (dx / d) * min;
                out.z = o.z + (dz / d) * min;
            });
        }
        const rr = Math.hypot(out.x, out.z), limit = WORLD_RADIUS - 1.5 - r;
        if (rr > limit) { out.x *= limit / rr; out.z *= limit / rr; }
    }

    private blocked(x: number, z: number, r: number): boolean {
        let hit = false;
        this.world.near(x, z, r + 1.6, (o) => { if (Math.hypot(x - o.x, z - o.z) < r + o.r) hit = true; });
        return hit;
    }

    // ---- spawning ------------------------------------------------------------------------------------------------------------

    /** Adds an enemy (the director and the tests use it). Stats scale with the current threat. */
    spawnEnemy(kind: EnemyKind, x: number, z: number): Enemy {
        const base = ENEMY_STATS[kind];
        const th = this.threat;
        const hpBonus = kind === "wisp" ? (th > 6 ? 1 : 0) : kind === "spitter" ? (th > 5 ? 1 : 0) : Math.floor(th);
        const e: Enemy = {
            id: this.nextId++, kind, x, z, vx: 0, vz: 0, kx: 0, kz: 0, hp: base.hp + hpBonus, maxHp: base.hp + hpBonus, r: base.r,
            speed: base.speed * Math.min(1.25, 1 + 0.03 * th), cd: kind === "spitter" ? 1 + this.rng.next() * 1.5 : 0.4, age: 0, flash: 0,
        };
        this.enemies.push(e);
        this.emit("spawn", x, z, kind);
        return e;
    }

    private spawnPosition(minD: number, maxD: number): { x: number; z: number } | null {
        for (let i = 0; i < 10; i++) {
            const a = this.rng.next() * Math.PI * 2, d = this.rng.range(minD, maxD);
            const x = this.x + Math.cos(a) * d, z = this.z + Math.sin(a) * d;
            if (Math.hypot(x, z) > WORLD_RADIUS - 3) continue;
            if (this.blocked(x, z, 1.3)) continue;
            return { x, z };
        }
        return null;
    }

    private pickKind(): EnemyKind {
        const th = this.threat;
        const wSpit = th >= 1.2 ? 0.3 + 0.07 * th : 0, wBrute = th >= 2.6 ? 0.1 + 0.05 * th : 0;
        let pick = this.rng.next() * (1 + wSpit + wBrute);
        if ((pick -= 1) < 0) return "wisp";
        if ((pick -= wSpit) < 0) return "spitter";
        return "brute";
    }

    private director(dt: number): void {
        if (!this.spawns) return;
        this.spawnT -= dt;
        if (this.spawnT > 0) return;
        const th = this.threat;
        this.spawnT = Math.max(0.8, 3.4 - 0.3 * th);
        const cap = Math.min(40, Math.floor(8 + 2.6 * th));
        const group = Math.min(6, 1 + Math.floor(th / 2.5));
        for (let i = 0; i < group && this.enemies.length < cap; i++) {
            const p = this.spawnPosition(22, 32);
            if (p) this.spawnEnemy(this.pickKind(), p.x, p.z);
        }
    }

    /** The ambush when a shard is taken: a ring of creatures closes in around the player. */
    private ambush(scale: number): void {
        const n = Math.round((3 + this.shardsCollected) * scale);
        const brutes = scale < 1 ? 0 : this.shardsCollected >= 7 ? 2 : this.shardsCollected >= 4 ? 1 : 0;
        for (let i = 0; i < n + brutes; i++) {
            const a = (i / (n + brutes)) * Math.PI * 2 + this.rng.next() * 0.4;
            const d = 15 + this.rng.next() * 4;
            let x = this.x + Math.cos(a) * d, z = this.z + Math.sin(a) * d;
            const rr = Math.hypot(x, z);
            if (rr > WORLD_RADIUS - 3) { x *= (WORLD_RADIUS - 3) / rr; z *= (WORLD_RADIUS - 3) / rr; }
            if (this.blocked(x, z, 1.3)) continue;
            this.spawnEnemy(i >= n ? "brute" : i % 4 === 3 && this.shardsCollected >= 2 ? "spitter" : "wisp", x, z);
        }
    }

    // ---- damage --------------------------------------------------------------------------------------------------------------

    private hurt(dmg: number, fx: number, fz: number): void {
        if (this.invuln > 0 || this.dashT > 0 || this.state !== "playing") return;
        this.hp = Math.max(0, this.hp - dmg);
        this.invuln = 0.5;
        this.sinceHurt = 0;
        this.hurtFlash = 0.35;
        this.combo = 0;
        this.comboT = 0;
        this.emit("hurt", this.x, this.z, undefined, dmg);
        // a small shove away from the source
        const d = Math.hypot(this.x - fx, this.z - fz) || 1;
        this.vx += ((this.x - fx) / d) * 6;
        this.vz += ((this.z - fz) / d) * 6;
        if (this.hp <= 0) this.lose("slain");
    }

    private killEnemy(e: Enemy): void {
        const idx = this.enemies.indexOf(e);
        if (idx < 0) return;
        this.enemies.splice(idx, 1);
        this.kills++;
        this.combo++;
        this.bestCombo = Math.max(this.bestCombo, this.combo);
        this.comboT = 3;
        this.score += Math.round(ENEMY_STATS[e.kind].score * this.multiplier);
        this.emit("kill", e.x, e.z, e.kind, this.combo);
        // drops
        const r = this.rng.next();
        const heartChance = (this.hp < 45 ? 0.2 : 0.07) + (e.kind === "brute" ? 0.5 : 0);
        if (r < heartChance) { this.pickups.push({ id: this.nextId++, kind: "heart", x: e.x, z: e.z, age: 0 }); this.emit("drop", e.x, e.z, "heart"); }
        else if (r < heartChance + (e.kind === "spitter" ? 0.12 : 0.04)) { this.pickups.push({ id: this.nextId++, kind: "power", x: e.x, z: e.z, age: 0 }); this.emit("drop", e.x, e.z, "power"); }
    }

    private damageEnemy(e: Enemy, dmg: number, dx: number, dz: number, knock: number): void {
        e.hp -= dmg;
        e.flash = 0.12;
        e.kx += dx * knock;
        e.kz += dz * knock;
        if (e.hp <= 1e-6) this.killEnemy(e);
    }

    private lose(reason: "slain" | "night"): void {
        if (this.state !== "playing") return;
        this.state = "lost";
        this.loseReason = reason;
        this.combo = 0;
        this.emit("lose", this.x, this.z, reason);
    }

    private win(): void {
        if (this.state !== "playing") return;
        this.state = "won";
        this.bonus = 3000 + Math.floor(this.timeLeft) * 5 + Math.round(this.hp) * 10;
        this.emit("win", this.x, this.z);
    }

    // ---- one step ------------------------------------------------------------------------------------------------------------

    step(dt: number, c: Controls): void {
        if (this.state !== "playing") return;
        this.time += dt;
        if (this.time >= TIME_LIMIT) { this.lose("night"); return; }
        this.invuln = Math.max(0, this.invuln - dt);
        this.hurtFlash = Math.max(0, this.hurtFlash - dt);
        this.power = Math.max(0, this.power - dt);
        this.dashCd = Math.max(0, this.dashCd - dt);
        this.novaCd = Math.max(0, this.novaCd - dt);
        this.fireCd = Math.max(0, this.fireCd - dt);
        this.comboT = Math.max(0, this.comboT - dt);
        this.sinceHurt += dt;
        if (this.sinceHurt > 5) this.hp = Math.min(MAX_HP, this.hp + 2 * dt);
        if (this.comboT === 0) this.combo = 0;

        this.stepPlayer(dt, c);
        this.director(dt);
        this.stepEnemies(dt);
        this.stepBolts(dt);
        this.stepPickups(dt);
        this.stepObjectives(dt);
    }

    private stepPlayer(dt: number, c: Controls): void {
        this.aim = c.aim;
        let mx = c.moveX, mz = c.moveZ;
        const ml = Math.hypot(mx, mz);
        if (ml > 1) { mx /= ml; mz /= ml; }
        this.moving = ml > 0.05;

        if (c.dash && this.dashCd === 0 && this.dashT === 0) {
            const l = ml > 0.05 ? ml : 1;
            this.dashDx = ml > 0.05 ? mx / l : Math.sin(c.aim);
            this.dashDz = ml > 0.05 ? mz / l : Math.cos(c.aim);
            this.dashT = 0.2;
            this.dashCd = 1.4;
            this.invuln = Math.max(this.invuln, 0.3);
            this.emit("dash", this.x, this.z);
        }
        if (this.dashT > 0) {
            this.dashT = Math.max(0, this.dashT - dt);
            this.vx = this.dashDx * 20;
            this.vz = this.dashDz * 20;
        } else {
            const speed = PLAYER_SPEED * (c.fire ? 0.88 : 1);
            const k = Math.min(1, 14 * dt);
            this.vx += (mx * speed - this.vx) * k;
            this.vz += (mz * speed - this.vz) * k;
        }
        const p = { x: this.x + this.vx * dt, z: this.z + this.vz * dt };
        this.resolve(p, PLAYER_RADIUS);
        this.x = p.x;
        this.z = p.z;

        // fire
        if (c.fire && this.fireCd === 0) {
            this.fireCd = this.fireInterval;
            const spread = this.power > 0 ? [-0.14, 0, 0.14] : [0];
            for (const s of spread) {
                const a = c.aim + s + (this.rng.next() - 0.5) * 0.03;
                this.bolts.push({
                    id: this.nextId++, x: this.x + Math.sin(a) * 0.9, z: this.z + Math.cos(a) * 0.9, vx: Math.sin(a) * 34, vz: Math.cos(a) * 34,
                    life: 0.85, dmg: this.boltDamage, friendly: true, r: 0.25,
                });
            }
            this.shots++;
            this.emit("shot", this.x, this.z);
        }
        // nova blast
        if (c.nova && this.novaCd === 0) {
            this.novaCd = this.novaCooldown;
            this.emit("nova", this.x, this.z);
            for (const e of [...this.enemies]) {
                const dx = e.x - this.x, dz = e.z - this.z, d = Math.hypot(dx, dz);
                if (d < NOVA_RADIUS + e.r) this.damageEnemy(e, e.kind === "brute" ? 5 : 6, dx / (d || 1), dz / (d || 1), 16);
            }
            this.bolts = this.bolts.filter((b) => b.friendly || Math.hypot(b.x - this.x, b.z - this.z) > NOVA_RADIUS);
        }
    }

    private stepEnemies(dt: number): void {
        const th = this.threat;
        for (const e of [...this.enemies]) {
            e.age += dt;
            e.flash = Math.max(0, e.flash - dt);
            e.cd = Math.max(0, e.cd - dt);
            const dx = this.x - e.x, dz = this.z - e.z, d = Math.hypot(dx, dz) || 1e-6;
            let ux = dx / d, uz = dz / d;
            let sp = e.speed;
            if (e.kind === "wisp") {
                const weave = Math.sin(e.age * 3.1 + e.id) * 0.35;
                const wx = ux - uz * weave, wz = uz + ux * weave;
                const wl = Math.hypot(wx, wz);
                ux = wx / wl; uz = wz / wl;
            } else if (e.kind === "spitter") {
                if (d < 9) { ux = -ux; uz = -uz; }
                else if (d < 15) { const s = e.id % 2 ? 1 : -1; const tx = -uz * s, tz = ux * s; ux = tx; uz = tz; sp *= 0.55; }
                if (e.cd === 0 && d < 24) {
                    // lead the target a little so that standing still is punished and moving is rewarded
                    const lx = this.x + this.vx * 0.3 - e.x, lz = this.z + this.vz * 0.3 - e.z, ll = Math.hypot(lx, lz) || 1;
                    this.bolts.push({ id: this.nextId++, x: e.x, z: e.z, vx: (lx / ll) * 14, vz: (lz / ll) * 14, life: 2.4, dmg: 8, friendly: false, r: 0.3 });
                    e.cd = Math.max(1.5, 2.8 - 0.05 * th);
                    this.emit("enemyShot", e.x, e.z);
                }
            }
            // steer, knock back, collide
            e.vx += (ux * sp - e.vx) * Math.min(1, 6 * dt);
            e.vz += (uz * sp - e.vz) * Math.min(1, 6 * dt);
            e.kx *= Math.exp(-6 * dt);
            e.kz *= Math.exp(-6 * dt);
            const p = { x: e.x + (e.vx + e.kx) * dt, z: e.z + (e.vz + e.kz) * dt };
            // keep apart
            for (const o of this.enemies) {
                if (o === e) continue;
                const sx = p.x - o.x, sz = p.z - o.z, min = e.r + o.r, s2 = sx * sx + sz * sz;
                if (s2 < min * min && s2 > 1e-8) {
                    const s = Math.sqrt(s2), push = (min - s) * 0.35;
                    p.x += (sx / s) * push;
                    p.z += (sz / s) * push;
                }
            }
            this.resolve(p, e.r);
            e.x = p.x;
            e.z = p.z;

            // touch the player
            if (d < e.r + PLAYER_RADIUS + 0.15) {
                if (e.kind === "wisp") {
                    this.hurt(10, e.x, e.z);
                    this.enemies.splice(this.enemies.indexOf(e), 1);
                    this.emit("explode", e.x, e.z, "wisp");
                } else if (e.kind === "brute" && e.cd === 0) {
                    this.hurt(20, e.x, e.z);
                    e.cd = 1.0;
                    this.emit("explode", e.x, e.z, "brute");
                }
            }
        }
    }

    private stepBolts(dt: number): void {
        const keep: Bolt[] = [];
        for (const b of this.bolts) {
            b.life -= dt;
            if (b.life <= 0) continue;
            // move in two sub steps so that fast bolts do not skip thin targets
            let dead = false;
            for (let s = 0; s < 2 && !dead; s++) {
                b.x += (b.vx * dt) / 2;
                b.z += (b.vz * dt) / 2;
                this.world.near(b.x, b.z, 1.6, (o) => {
                    if (!dead && o.tall && Math.hypot(b.x - o.x, b.z - o.z) < o.r + b.r) { dead = true; this.emit("impact", b.x, b.z, "wall"); }
                });
                if (dead) break;
                if (Math.hypot(b.x, b.z) > WORLD_RADIUS) { dead = true; break; }
                if (b.friendly) {
                    for (const e of this.enemies) {
                        if (Math.hypot(b.x - e.x, b.z - e.z) < e.r + b.r) {
                            dead = true;
                            this.hits++;
                            const l = Math.hypot(b.vx, b.vz);
                            this.emit("hit", b.x, b.z, e.kind);
                            this.damageEnemy(e, b.dmg, b.vx / l, b.vz / l, e.kind === "brute" ? 1.5 : 4);
                            break;
                        }
                    }
                } else if (Math.hypot(b.x - this.x, b.z - this.z) < PLAYER_RADIUS + b.r) {
                    dead = true;
                    this.hurt(b.dmg, b.x - b.vx * 0.1, b.z - b.vz * 0.1);
                    this.emit("impact", b.x, b.z, "player");
                }
            }
            if (!dead) keep.push(b);
        }
        this.bolts = keep;
    }

    private stepPickups(dt: number): void {
        this.pickups = this.pickups.filter((p) => {
            p.age += dt;
            if (p.age > 25) return false;
            const d = Math.hypot(p.x - this.x, p.z - this.z);
            if (d < 2.6) {
                // drawn toward the player
                p.x += ((this.x - p.x) / (d || 1)) * 9 * dt;
                p.z += ((this.z - p.z) / (d || 1)) * 9 * dt;
            }
            if (d < 0.9) {
                if (p.kind === "heart") this.hp = Math.min(MAX_HP, this.hp + 30);
                else this.power = 9;
                this.emit("pickup", p.x, p.z, p.kind);
                return false;
            }
            return true;
        });
    }

    private stepObjectives(dt: number): void {
        const current = this.attuning;
        this.world.shards.forEach((s, i) => {
            if (this.shardsTaken[i]) return;
            const before = this.attune[i]!;
            if (i === current) {
                const after = Math.min(1, before + dt / this.attuneTime);
                this.attune[i] = after;
                if (before === 0) {
                    this.emit("attune", s.x, s.z);
                    if (this.spawns) this.ambush(1);
                } else if (before < 0.5 && after >= 0.5 && this.spawns) this.ambush(0.7);
                if (after < 1) return;
                this.shardsTaken[i] = true;
                this.shardsCollected++;
                this.score += 1000;
                this.hp = Math.min(MAX_HP, this.hp + 15);
                this.novaCd = 0;
                this.emit("shard", s.x, s.z, undefined, this.shardsCollected);
                if (this.shardsCollected === SHARD_COUNT) {
                    this.extractionOpen = true;
                    this.extractionOpenedAt = this.time;
                    this.emit("open", this.world.extraction.x, this.world.extraction.z);
                }
            } else if (before > 0) {
                this.attune[i] = Math.max(0, before - (dt / this.attuneTime) * 0.5);
            }
        });
        if (this.extractionOpen) {
            const g = this.world.extraction;
            if (Math.hypot(this.x - g.x, this.z - g.z) < EXTRACTION_RADIUS) this.charge = Math.min(1, this.charge + dt / EXTRACTION_TIME);
            else this.charge = Math.max(0, this.charge - dt / 3);
            if (this.charge >= 1) this.win();
        }
        void this.extractionOpenedAt;
    }

    // ---- state for tests, replays and the log ------------------------------------------------------------------------------

    snapshot(): Record<string, unknown> {
        const r = (n: number): number => Math.round(n * 1000) / 1000;
        return {
            state: this.state, time: r(this.time), hp: r(this.hp), score: this.score, kills: this.kills, shards: this.shardsCollected,
            x: r(this.x), z: r(this.z), attune: r(this.attune.reduce((a, b) => a + b, 0)), enemies: this.enemies.length, bolts: this.bolts.length, combo: this.combo, charge: r(this.charge),
            shots: this.shots, hits: this.hits,
        };
    }

    /** A compact fingerprint of everything that matters (positions of all entities and the random generator): equal for equal games. */
    digest(): string {
        let h = 2166136261;
        const add = (v: number): void => { h = Math.imul(h ^ (Math.round(v * 1000) | 0), 16777619) >>> 0; };
        add(this.x); add(this.z); add(this.hp); add(this.score); add(this.kills); add(this.time);
        for (const e of this.enemies) { add(e.id); add(e.x); add(e.z); add(e.hp); }
        for (const b of this.bolts) { add(b.x); add(b.z); }
        for (const p of this.pickups) { add(p.x); add(p.z); }
        for (const s of this.rng.state) h = Math.imul(h ^ s, 16777619) >>> 0;
        return h.toString(16).padStart(8, "0");
    }
}
