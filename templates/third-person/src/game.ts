// The game rules, without any rendering: a character walks, jumps and swings at enemies that chase it over a navigation mesh. Keeping
// this separate from main.ts lets the tests, the replays and `nova sim` run the exact same code without a window.
import { Character, Crowd, NavMesh, Physics, random, type Vec3 } from "nova";
import { BOXES, levelTriangles } from "./level";

export interface Controls {
    /** -1..1, positive = right of the camera. */
    moveX: number;
    /** -1..1, positive = away from the camera. */
    moveZ: number;
    jump: boolean;
    attack: boolean;
}

export const NO_CONTROLS: Controls = { moveX: 0, moveZ: 0, jump: false, attack: false };

export interface Enemy {
    agent: number;
    hp: number;
    alive: boolean;
}

export interface GameOptions {
    enemies?: number;
    /** Hit points of an enemy (default 3). */
    enemyHp?: number;
}

export type GameState = "playing" | "won" | "lost";

/** The character is on its own physics layer, so that rays for sound, sight or shots can ignore it. */
export const PLAYER_LAYER = 1;
export const WORLD_MASK = 0xffff & ~(1 << PLAYER_LAYER);
export const WALK_SPEED = 5;
export const JUMP_SPEED = 6;
const ATTACK_RANGE = 2.3;
const ATTACK_COOLDOWN = 0.45;
const ENEMY_SPEED = 2.4;
const CONTACT_DAMAGE = 14;   // hit points per second while an enemy touches the player

export class Game {
    readonly physics = new Physics({ autoStep: false });
    readonly nav: NavMesh;
    readonly crowd: Crowd;
    readonly character: Character;
    readonly enemies: Enemy[] = [];
    hp = 100;
    score = 0;
    state: GameState = "playing";
    /** Direction the character faces (radians around y, 0 = towards -z). */
    heading = 0;
    /** Seconds since the last swing; the attack animation plays while it is below ATTACK_COOLDOWN. */
    sinceAttack = 10;
    /** Number of attacks that hit something, and the number of times the character was hurt (for sounds and effects). */
    hits = 0;
    hurtTime = 0;
    elapsed = 0;
    private frame = 0;
    private readonly enemyCount: number;
    private readonly enemyHp: number;
    /** Set for one step after an attack, a hit or a kill (the game's audio and effects read these). */
    events: Array<"attack" | "hit" | "kill" | "hurt" | "jump"> = [];

    constructor(options: GameOptions = {}) {
        for (const b of BOXES) {
            this.physics.addBody({
                shape: "box", motion: "static", friction: 0.8,
                halfExtents: [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2],
                position: [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2],
            });
        }
        this.character = this.physics.addCharacter({ position: [0, 0.05, 0], radius: 0.35, height: 1.7, layer: PLAYER_LAYER });
        this.nav = NavMesh.build(levelTriangles(), { agentRadius: 0.4, agentHeight: 1.7, cellSize: 0.25 });
        this.crowd = new Crowd(this.nav, { maxAgents: 64 });
        this.enemyCount = options.enemies ?? 4;
        this.enemyHp = options.enemyHp ?? 3;
        this.spawnEnemies();
    }

    private spawnEnemies(): void {
        const corners: Vec3[] = [[-16, 0, -16], [16, 0, -16], [-16, 0, 16], [16, 0, 16]];
        for (let i = 0; i < this.enemyCount; i++) {
            const c = corners[i % corners.length]!;
            const p: Vec3 = [c[0] + random.range(-2, 2), 0, c[2] + random.range(-2, 2)];
            const agent = this.crowd.addAgent({ position: p, maxSpeed: ENEMY_SPEED, radius: 0.4 });
            this.enemies.push({ agent, hp: this.enemyHp, alive: true });
        }
    }

    /** Starts the round again: full health, no score, the character at the start and a new set of enemies. */
    restart(): void {
        for (const e of this.enemies) if (e.alive) this.crowd.removeAgent(e.agent);
        this.enemies.length = 0;
        this.hp = 100;
        this.score = 0;
        this.state = "playing";
        this.elapsed = 0;
        this.sinceAttack = 10;
        this.character.teleport([0, 0.05, 0]);
        this.spawnEnemies();
    }

    get position(): Vec3 { return this.character.position; }
    get aliveEnemies(): number { return this.enemies.filter((e) => e.alive).length; }

    /** Advances the game by one fixed step. `cameraYaw` is the direction the camera looks in (radians around y, 0 = towards -z). */
    step(dt: number, controls: Controls, cameraYaw: number): void {
        this.events = [];
        if (this.state !== "playing") controls = NO_CONTROLS;
        this.frame++;
        this.elapsed += dt;
        this.sinceAttack += dt;
        this.hurtTime = Math.max(0, this.hurtTime - dt);

        // Movement relative to the camera.
        const fx = -Math.sin(cameraYaw), fz = -Math.cos(cameraYaw);
        const rx = Math.cos(cameraYaw), rz = -Math.sin(cameraYaw);
        let vx = fx * controls.moveZ + rx * controls.moveX;
        let vz = fz * controls.moveZ + rz * controls.moveX;
        const len = Math.hypot(vx, vz);
        if (len > 1) { vx /= len; vz /= len; }
        if (len > 0.01) this.heading = Math.atan2(-vx, -vz);
        const wasOnGround = this.character.state.onGround;
        const s = this.character.move({ velocity: [vx * WALK_SPEED, 0, vz * WALK_SPEED], jumpSpeed: controls.jump ? JUMP_SPEED : 0, airControl: 0.4 }, dt);
        if (controls.jump && wasOnGround && !s.onGround) this.events.push("jump");
        this.physics.step(dt);

        // Attack: everything within range and in front of the character takes a hit.
        if (controls.attack && this.sinceAttack >= ATTACK_COOLDOWN) {
            this.sinceAttack = 0;
            this.events.push("attack");
            const p = this.character.position;
            const hx = -Math.sin(this.heading), hz = -Math.cos(this.heading);
            for (const e of this.enemies) {
                if (!e.alive) continue;
                const a = this.crowd.agent(e.agent);
                const dx = a.position![0]! - p[0], dz = a.position![2]! - p[2];
                const d = Math.hypot(dx, dz);
                if (d < ATTACK_RANGE && (d < 0.6 || (dx * hx + dz * hz) / d > 0.3)) {
                    e.hp--;
                    this.hits++;
                    this.events.push("hit");
                    if (e.hp <= 0) {
                        e.alive = false;
                        this.crowd.removeAgent(e.agent);
                        this.score += 100;
                        this.events.push("kill");
                    }
                }
            }
        }

        // Enemies chase: every quarter second they pick the character's position as their target.
        if (this.frame % 15 === 1) {
            // The character can be off the navigation mesh (on a crate, in the air, past the edge): chase the closest point on it.
            const target = this.nav.nearest(this.character.position, [4, 8, 4]);
            if (target) for (const e of this.enemies) if (e.alive) this.crowd.setTarget(e.agent, target);
        }
        this.crowd.update(dt);

        // Contact damage.
        const p = this.character.position;
        let touching = 0;
        for (const e of this.enemies) {
            if (!e.alive) continue;
            const a = this.crowd.agent(e.agent).position!;
            if (Math.hypot(a[0]! - p[0], a[2]! - p[2]) < 1.0) touching++;
        }
        if (touching > 0 && this.state === "playing") {
            this.hp = Math.max(0, this.hp - CONTACT_DAMAGE * touching * dt);
            if (this.hurtTime <= 0) { this.hurtTime = 0.4; this.events.push("hurt"); }
        }
        if (this.state === "playing") {
            if (this.hp <= 0) this.state = "lost";
            else if (this.enemies.length > 0 && this.aliveEnemies === 0) { this.state = "won"; this.score += Math.round(this.hp); }
        }
    }

    /** A plain summary of the simulation state (for state hashes, saves and tests). Values are rounded so that the text is stable. */
    snapshot(): Record<string, unknown> {
        const r = (n: number): number => Math.round(n * 1000) / 1000;
        const p = this.character.position;
        return {
            frame: this.frame, state: this.state, hp: r(this.hp), score: this.score, position: [r(p[0]), r(p[1]), r(p[2])],
            enemies: this.enemies.map((e) => {
                if (!e.alive) return null;
                const a = this.crowd.agent(e.agent).position!;
                return { hp: e.hp, position: [r(a[0]!), r(a[2]!)] };
            }),
        };
    }

    /** The part of the state a save file keeps. */
    toSave(): { hp: number; score: number; position: Vec3; enemies: Array<{ hp: number; position: Vec3 } | null> } {
        const p = this.character.position;
        return {
            hp: this.hp, score: this.score, position: [p[0], p[1], p[2]],
            enemies: this.enemies.map((e) => (e.alive ? { hp: e.hp, position: this.crowd.agent(e.agent).position as Vec3 } : null)),
        };
    }

    /** Restores a saved state. */
    load(data: ReturnType<Game["toSave"]>): void {
        this.hp = data.hp;
        this.score = data.score;
        this.character.teleport(data.position);
        data.enemies.forEach((saved, i) => {
            const e = this.enemies[i];
            if (!e) return;
            if (!saved) {
                if (e.alive) { e.alive = false; this.crowd.removeAgent(e.agent); }
                return;
            }
            e.hp = saved.hp;
            if (!e.alive) {
                e.agent = this.crowd.addAgent({ position: saved.position, maxSpeed: ENEMY_SPEED, radius: 0.4 });
                e.alive = true;
            } else {
                this.crowd.removeAgent(e.agent);
                e.agent = this.crowd.addAgent({ position: saved.position, maxSpeed: ENEMY_SPEED, radius: 0.4 });
            }
        });
        this.state = this.hp <= 0 ? "lost" : this.enemies.length > 0 && this.aliveEnemies === 0 ? "won" : "playing";
    }

    dispose(): void {
        this.crowd.dispose();
        this.nav.dispose();
        this.physics.dispose();
    }
}
