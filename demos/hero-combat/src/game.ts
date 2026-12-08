// The rules of the game, without any rendering: a hero fights enemies that patrol, chase, attack, stagger and die, props break into physical
// pieces, drones shoot bolts. Tests, replays and the window all run this same code, at a fixed 1/60 s step with a seeded random generator, so the same
// inputs always give the same state (`snapshot()` is registered with `registerState`).
//
// Conventions: x is east, z is south; a heading h means "faces (sin h, cos h)" (heading 0 faces +z, the way the humanoid model looks); the camera yaw y
// looks along (sin y, cos y), so "right" is (-cos y, sin y).
import {
    CharacterController, Crowd, Destructible, MeshStandardMaterial, NavMesh, Physics, Random, humanoidMotionDatabase,
} from "nova";
import type { Character, Group, Humanoid, Material, RigidBody } from "nova";
import { ARENA_HALF, BRAZIERS, COLUMNS, ENEMY_SPAWNS, HERO_START, LAYER_HERO, LAYER_STATIC, PATROL, PROPS, SLABS, levelTriangles } from "./level";
import type { EnemySpawn, PropKind, V3 } from "./level";

// ---- tuning ---------------------------------------------------------------------------------------------------------------------------

export const WALK_SPEED = 2.0;
export const RUN_SPEED = 3.4;
export const HERO_MAX_HP = 100;
export const STAMINA_MAX = 100;

export interface AttackSpec { hit: number; total: number; chainFrom: number; damage: number; range: number; arc: number; lunge: number; stamina: number; knock: number; stagger: number; shake: number; hitstop: number }
/** Light combo (three strikes) and the heavy strike. Times are seconds from the start of the attack. */
export const LIGHT: AttackSpec[] = [
    { hit: 0.16, total: 0.42, chainFrom: 0.2, damage: 10, range: 2.2, arc: 0.45, lunge: 2.6, stamina: 6, knock: 0.35, stagger: 0.32, shake: 0.18, hitstop: 0.05 },
    { hit: 0.16, total: 0.42, chainFrom: 0.2, damage: 12, range: 2.2, arc: 0.45, lunge: 2.6, stamina: 6, knock: 0.45, stagger: 0.36, shake: 0.2, hitstop: 0.055 },
    { hit: 0.24, total: 0.66, chainFrom: 9, damage: 18, range: 2.5, arc: 0.2, lunge: 3.4, stamina: 9, knock: 1.1, stagger: 0.6, shake: 0.4, hitstop: 0.09 },
];
export const HEAVY: AttackSpec = { hit: 0.5, total: 1.0, chainFrom: 9, damage: 34, range: 2.7, arc: -0.35, lunge: 3.2, stamina: 22, knock: 1.8, stagger: 0.8, shake: 0.65, hitstop: 0.13 };
export const DODGE = { total: 0.56, invulnFrom: 0.04, invulnTo: 0.4, speed: 8.2, stamina: 18 };

export type EnemyKind = "grunt" | "brute" | "drone";
export interface EnemyType {
    hp: number; speed: number; radius: number; range: number; windup: number; recover: number; cooldown: number; damage: number; aggro: number;
    /** Hits of a prop it breaks with one strike (0 = does not hurt props). */
    propDamage: number; ranged: boolean;
    /** Only a heavy attack or a finisher interrupts it. */
    poise: boolean; score: number;
}
export const ENEMY_TYPES: Record<EnemyKind, EnemyType> = {
    grunt: { hp: 40, speed: 3.0, radius: 0.4, range: 1.9, windup: 0.5, recover: 0.7, cooldown: 1.1, damage: 9, aggro: 16, propDamage: 0.5, ranged: false, poise: false, score: 100 },
    brute: { hp: 100, speed: 2.2, radius: 0.55, range: 2.4, windup: 0.85, recover: 1.0, cooldown: 1.7, damage: 18, aggro: 16, propDamage: 1, ranged: false, poise: true, score: 250 },
    drone: { hp: 30, speed: 2.8, radius: 0.4, range: 0, windup: 0.7, recover: 0.5, cooldown: 2.3, damage: 8, aggro: 20, propDamage: 0, ranged: true, poise: false, score: 150 },
};
const BOLT_SPEED = 13;
const MAX_ATTACKERS = 2;

export interface Controls {
    /** -1..1, positive = to the right of the camera. */
    moveX: number;
    /** -1..1, positive = away from the camera. */
    moveZ: number;
    run: boolean;
    /** Edges: true only in the step in which the button went down. */
    light: boolean;
    heavy: boolean;
    dodge: boolean;
    lock: boolean;
    /** Camera yaw (radians): what "forward" means for the movement keys. */
    yaw: number;
}
export const NO_CONTROLS: Controls = { moveX: 0, moveZ: 0, run: false, light: false, heavy: false, dodge: false, lock: false, yaw: Math.PI };

// ---- state ----------------------------------------------------------------------------------------------------------------------------

export type HeroMode = "free" | "light" | "heavy" | "dodge" | "hurt" | "dead";
export type EnemyState = "patrol" | "chase" | "attack" | "hurt" | "dead";
export type GameState = "playing" | "won" | "lost";

export interface HeroState {
    mode: HeroMode;
    /** Seconds in the current mode. */
    t: number;
    /** Index (0..2) of the light attack that plays or played last. */
    combo: number;
    /** Seconds left in which a new light attack continues the combo after the last one ended. */
    comboGrace: number;
    hp: number;
    stamina: number;
    staminaDelay: number;
    /** Seconds of invulnerability left (dodge, after a hit). */
    invuln: number;
    /** The attack's hit has been applied. */
    didHit: boolean;
    buffer: "" | "light" | "heavy" | "dodge";
    dodgeDir: [number, number];
    lock: number;
    /** The current attack: spec of the strike. */
    attack: AttackSpec;
}

export interface Enemy {
    id: number;
    kind: EnemyKind;
    state: EnemyState;
    hp: number;
    /** Index of its agent in the crowd. */
    agent: number;
    x: number;
    z: number;
    vx: number;
    vz: number;
    heading: number;
    t: number;
    cooldown: number;
    patrol: number;
    hurtTime: number;
    struck: boolean;
    alerted: boolean;
    deadT: number;
    /** Distance walked since the last footstep sound. */
    stride: number;
    /** Seconds since it was hit (for the flash), large when not recently. */
    sinceHit: number;
    strafe: number;
}

export interface Bolt { x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number; damage: number }

export interface Prop {
    index: number;
    kind: PropKind;
    toughness: number;
    damage: number;
    broken: boolean;
    /** Seconds since it broke. */
    age: number;
    destructible: Destructible;
    /** Seconds since it was last hit (a shake in the view). */
    sinceHit: number;
}

export type GameEvent =
    | { type: "swing"; heavy: boolean; combo: number; pos: V3 }
    | { type: "hit"; enemy: number; kind: EnemyKind; pos: V3; dir: [number, number]; heavy: boolean; damage: number; killed: boolean; stagger: boolean }
    | { type: "propHit"; prop: number; kind: PropKind; pos: V3; broke: boolean }
    | { type: "propBreak"; prop: number; kind: PropKind; pos: V3 }
    | { type: "dodge"; pos: V3 }
    | { type: "dodged"; pos: V3 }
    | { type: "hurt"; damage: number; pos: V3; dir: [number, number] }
    | { type: "death"; enemy: number; kind: EnemyKind; pos: V3 }
    | { type: "step"; pos: V3; hero: boolean; kind: EnemyKind | "hero" }
    | { type: "windup"; enemy: number; kind: EnemyKind; pos: V3 }
    | { type: "strike"; enemy: number; kind: EnemyKind; pos: V3; hit: boolean }
    | { type: "fire"; enemy: number; pos: V3; dir: V3 }
    | { type: "boltHit"; pos: V3; target: "hero" | "prop" | "wall" }
    | { type: "lock"; enemy: number }
    | { type: "end"; result: "won" | "lost" };

export interface PropMaterials { crate: Material; pillar: Material; wall: Material }

export interface GameOptions {
    /** The hero's humanoid (the caller adds hair, face, cape ...); `eyes: false` is fine without a renderer. */
    hero: Humanoid;
    /** Where the pieces of broken props are added (a Group in the scene). */
    parent: Group;
    seed?: number;
    materials?: PropMaterials;
    /** Number of enemies from `ENEMY_SPAWNS` (default all). */
    enemies?: number;
}

const wrapAngle = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
const r3 = (n: number): number => Math.round(n * 1000) / 1000;

export class Game {
    readonly physics = new Physics({ autoStep: false });
    readonly nav: NavMesh;
    readonly crowd: Crowd;
    readonly character: Character;
    readonly controller: CharacterController;
    readonly hero: HeroState;
    readonly humanoid: Humanoid;
    enemies: Enemy[] = [];
    props: Prop[] = [];
    bolts: Bolt[] = [];
    state: GameState = "playing";
    score = 0;
    kills = 0;
    /** Consecutive hits without being hit, and seconds left before the count resets. */
    combo = 0;
    comboTimer = 0;
    bestCombo = 0;
    /** Seconds of freeze left after an impact (everything but the camera stands still). */
    hitstop = 0;
    /** Camera shake amount 0..1 (decays). */
    shake = 0;
    /** Camera yaw of the last step (what movement is relative to). */
    yaw = Math.PI;
    frame = 0;
    elapsed = 0;
    /** Events of the last step (the view plays sounds and effects from them). */
    events: GameEvent[] = [];
    /** Called after the hero's pose is computed by the controller each step (the view layers IK on it). */
    onHeroPose: ((dt: number) => void) | null = null;
    readonly rng: Random;
    private readonly parent: Group;
    private readonly materials: PropMaterials;
    private readonly enemyCount: number;
    private readonly alive: boolean[] = [];
    private pendingNav: Array<{ min: V3; max: V3 }> = [];
    private contactPrev: [boolean, boolean] = [true, true];
    private navHero: V3 = [0, 0, 0];
    private readonly agentPos = new Map<number, [number, number, number, number]>();

    constructor(options: GameOptions) {
        this.humanoid = options.hero;
        this.parent = options.parent;
        this.rng = new Random(options.seed ?? 1);
        this.enemyCount = Math.min(options.enemies ?? ENEMY_SPAWNS.length, ENEMY_SPAWNS.length);
        this.materials = options.materials ?? {
            crate: new MeshStandardMaterial({ color: 0x7a5a38, roughness: 0.85 }),
            pillar: new MeshStandardMaterial({ color: 0x9a948a, roughness: 0.85 }),
            wall: new MeshStandardMaterial({ color: 0x85736a, roughness: 0.9 }),
        };
        // fixed architecture: floor, walls, columns, brazier pedestals on their own layer
        for (const s of SLABS) {
            this.physics.addBody({
                shape: "box", motion: "static", layer: LAYER_STATIC, friction: 0.8,
                halfExtents: [(s.max[0] - s.min[0]) / 2, (s.max[1] - s.min[1]) / 2, (s.max[2] - s.min[2]) / 2],
                position: [(s.min[0] + s.max[0]) / 2, (s.min[1] + s.max[1]) / 2, (s.min[2] + s.max[2]) / 2],
            });
        }
        for (const c of COLUMNS) this.physics.addBody({ shape: "cylinder", motion: "static", layer: LAYER_STATIC, radius: c.radius, halfHeight: c.height / 2, position: [c.x, c.height / 2, c.z] });
        for (const b of BRAZIERS) this.physics.addBody({ shape: "box", motion: "static", layer: LAYER_STATIC, halfExtents: [0.4, 0.5, 0.4], position: [b[0], 0.5, b[2]] });
        this.character = this.physics.addCharacter({ position: [HERO_START[0], 0.02, HERO_START[2]], radius: 0.35, height: 1.7, layer: LAYER_HERO });
        this.nav = NavMesh.build(levelTriangles(), { agentRadius: 0.45, agentHeight: 1.8, cellSize: 0.25, tileSize: 64 });
        this.crowd = new Crowd(this.nav, { maxAgents: 64, maxAgentRadius: 0.7 });
        this.controller = new CharacterController(options.hero, humanoidMotionDatabase(options.hero), { position: [HERO_START[0], HERO_START[2]], heading: Math.PI, standingTurnRate: 3.5 });
        this.hero = this.newHero();
        this.spawnWorld();
    }

    private newHero(): HeroState {
        return {
            mode: "free", t: 0, combo: 0, comboGrace: 0, hp: HERO_MAX_HP, stamina: STAMINA_MAX, staminaDelay: 0, invuln: 0, didHit: false, buffer: "",
            dodgeDir: [0, 1], lock: -1, attack: LIGHT[0]!,
        };
    }

    private spawnWorld(): void {
        this.alive.length = 0;
        this.props = PROPS.map((spec, i) => {
            this.alive.push(true);
            const material = spec.kind === "crate" ? this.materials.crate : spec.kind === "pillar" ? this.materials.pillar : this.materials.wall;
            const destructible = new Destructible({
                physics: this.physics, parent: this.parent, halfExtents: spec.half, position: spec.position, material, pieces: spec.pieces, seed: spec.seed,
                density: spec.kind === "crate" ? 500 : 2200, friction: 0.7, restitution: 0.15,
            });
            return { index: i, kind: spec.kind, toughness: spec.toughness, damage: 0, broken: false, age: 0, destructible, sinceHit: 99 };
        });
        this.enemies = ENEMY_SPAWNS.slice(0, this.enemyCount).map((s, id) => this.newEnemy(s, id));
    }

    private newEnemy(spawn: EnemySpawn, id: number): Enemy {
        const t = ENEMY_TYPES[spawn.kind];
        const agent = this.crowd.addAgent({ position: spawn.position, maxSpeed: t.speed * 0.45, radius: t.radius, height: 1.8, maxAcceleration: 14, separationWeight: 2 });
        return {
            id, kind: spawn.kind, state: "patrol", hp: t.hp, agent, x: spawn.position[0], z: spawn.position[2], vx: 0, vz: 0, heading: 0, t: 0, cooldown: 1 + id * 0.15,
            patrol: id, hurtTime: 0, struck: false, alerted: false, deadT: 0, stride: 0, sinceHit: 99, strafe: id % 2 === 0 ? 1 : -1,
        };
    }

    /** Starts the round again: full health, the hero at the start, all enemies and props back. */
    restart(): void {
        for (const p of this.props) p.destructible.dispose();
        for (const e of this.enemies) if (e.state !== "dead") this.crowd.removeAgent(e.agent);
        this.nav.rebuild(levelTriangles(), [-ARENA_HALF, -2, -ARENA_HALF], [ARENA_HALF, 6, ARENA_HALF]);
        this.character.teleport([HERO_START[0], 0.02, HERO_START[2]]);
        this.controller.position = [HERO_START[0], HERO_START[2]];
        this.controller.heading = Math.PI;
        this.controller.setInput([0, 0]);
        Object.assign(this.hero, this.newHero());
        this.bolts.length = 0;
        this.state = "playing";
        this.score = 0; this.kills = 0; this.combo = 0; this.comboTimer = 0; this.bestCombo = 0;
        this.hitstop = 0; this.shake = 0; this.elapsed = 0;
        this.pendingNav.length = 0;
        this.spawnWorld();
        this.syncRoot();
    }

    get position(): [number, number] { return this.controller.position; }
    get heading(): number { return this.controller.heading; }
    get aliveEnemies(): number { return this.enemies.filter((e) => e.state !== "dead").length; }
    get frozen(): boolean { return this.hitstop > 0; }
    /** The enemy the hero is locked on to (or null). */
    get lockedEnemy(): Enemy | null { const e = this.hero.lock >= 0 ? this.enemies[this.hero.lock] : undefined; return e && e.state !== "dead" ? e : null; }

    private syncRoot(): void {
        const [x, z] = this.controller.position;
        this.humanoid.root.position.set(x, 0, z);
    }

    // ---- the step -------------------------------------------------------------------------------------------------------------------

    /** Advances the game by one fixed step. */
    step(dt: number, c: Controls): void {
        this.events = [];
        this.frame++;
        this.yaw = c.yaw;
        this.shake = Math.max(0, this.shake - dt * 2.4);
        for (const e of this.enemies) e.sinceHit += dt;
        for (const p of this.props) p.sinceHit += dt;
        if (this.hitstop > 0) {
            // everything stands still for a moment; a button pressed now is remembered
            this.hitstop -= dt;
            if (this.state === "playing") this.remember(c);
            return;
        }
        this.elapsed += dt;
        this.comboTimer = Math.max(0, this.comboTimer - dt);
        if (this.comboTimer === 0) this.combo = 0;
        if (this.state !== "playing") c = { ...NO_CONTROLS, yaw: c.yaw };
        this.stepHero(dt, c);
        this.readAgents();
        for (const e of this.enemies) this.stepEnemy(e, dt);
        this.crowd.update(dt);
        this.stepBolts(dt);
        this.stepProps(dt);
        this.physics.step(dt);
        if (this.state === "playing") {
            if (this.hero.hp <= 0) { this.state = "lost"; this.events.push({ type: "end", result: "lost" }); }
            else if (this.enemies.length > 0 && this.aliveEnemies === 0) { this.state = "won"; this.score += Math.round(this.hero.hp) * 5; this.events.push({ type: "end", result: "won" }); }
        }
    }

    private remember(c: Controls): void {
        const h = this.hero;
        if (c.light) h.buffer = "light";
        if (c.heavy) h.buffer = "heavy";
        if (c.dodge) h.buffer = "dodge";
    }

    private readAgents(): void {
        this.agentPos.clear();
        this.crowd.forEachAgent((i, x, _y, z, vx, _vy, vz) => { this.agentPos.set(i, [x, z, vx, vz]); });
        for (const e of this.enemies) {
            if (e.state === "dead") continue;
            const a = this.agentPos.get(e.agent);
            if (a) { e.x = a[0]; e.z = a[1]; e.vx = a[2]; e.vz = a[3]; }
        }
    }

    // ---- the hero ---------------------------------------------------------------------------------------------------------------------

    private wish(c: Controls): [number, number] {
        const fx = Math.sin(c.yaw), fz = Math.cos(c.yaw), rx = -Math.cos(c.yaw), rz = Math.sin(c.yaw);
        let x = fx * c.moveZ + rx * c.moveX, z = fz * c.moveZ + rz * c.moveX;
        const l = Math.hypot(x, z);
        if (l > 1) { x /= l; z /= l; }
        return [x, z];
    }

    private stepHero(dt: number, c: Controls): void {
        const h = this.hero, ctl = this.controller;
        h.t += dt;
        h.invuln = Math.max(0, h.invuln - dt);
        h.comboGrace = Math.max(0, h.comboGrace - dt);
        h.staminaDelay = Math.max(0, h.staminaDelay - dt);
        if (h.staminaDelay === 0 && h.mode !== "dead") h.stamina = Math.min(STAMINA_MAX, h.stamina + (h.mode === "free" ? 32 : 14) * dt);
        // the target dies: let go of it
        if (h.lock >= 0 && !this.lockedEnemy) { h.lock = -1; this.events.push({ type: "lock", enemy: -1 }); }
        if (c.lock && h.mode !== "dead") this.toggleLock();
        const [wx, wz] = this.wish(c);
        const wl = Math.hypot(wx, wz);

        // buffered buttons
        if (c.light) h.buffer = "light";
        if (c.heavy) h.buffer = "heavy";
        if (c.dodge) h.buffer = "dodge";

        switch (h.mode) {
            case "free": {
                if (h.buffer === "dodge" && h.stamina >= DODGE.stamina) { this.startDodge(wx, wz, wl); break; }
                if (h.buffer === "heavy" && h.stamina >= HEAVY.stamina) { this.startAttack("heavy", 0, wx, wz, wl); break; }
                if (h.buffer === "light" && h.stamina >= LIGHT[0]!.stamina) {
                    this.startAttack("light", h.comboGrace > 0 ? (h.combo + 1) % LIGHT.length : 0, wx, wz, wl);
                    break;
                }
                h.buffer = "";
                const speed = c.run ? RUN_SPEED : WALK_SPEED;
                ctl.setInput([wx * speed, wz * speed]);
                ctl.update(dt);
                this.moveCapsule(dt);
                break;
            }
            case "light":
            case "heavy": {
                const a = h.attack;
                // aim at the target while the strike winds up
                if (h.t < a.hit) this.aimAt(dt, 9);
                if (!h.didHit && h.t >= a.hit) this.applyAttack(h.mode === "heavy");
                const fx = Math.sin(ctl.heading), fz = Math.cos(ctl.heading);
                const lunging = h.t < a.hit + 0.05;
                ctl.setInput(lunging ? [fx * a.lunge, fz * a.lunge] : [wx * 0.8, wz * 0.8]);
                ctl.update(dt);
                this.moveCapsule(dt);
                const canCancel = h.t >= a.hit;
                if (canCancel && h.buffer === "dodge" && h.stamina >= DODGE.stamina) { this.startDodge(wx, wz, wl); break; }
                if (h.t >= a.total || (h.t >= a.chainFrom && h.buffer === "light") || (h.mode === "light" && h.t >= a.hit + 0.08 && h.buffer === "heavy")) {
                    const next = h.buffer;
                    if (next === "light" && h.mode === "light" && h.combo < LIGHT.length - 1 && h.stamina >= LIGHT[h.combo + 1]!.stamina && h.t >= a.chainFrom) {
                        this.startAttack("light", h.combo + 1, wx, wz, wl);
                    } else if (next === "heavy" && h.stamina >= HEAVY.stamina && h.t >= a.hit + 0.08) {
                        this.startAttack("heavy", 0, wx, wz, wl);
                    } else if (h.t >= a.total) {
                        h.mode = "free"; h.t = 0; h.buffer = "";
                        h.comboGrace = h.mode === "free" && a === HEAVY ? 0 : 0.28;
                    }
                }
                break;
            }
            case "dodge": {
                const u = h.t / DODGE.total;
                const speed = DODGE.speed * (1 - 0.65 * u);
                h.invuln = Math.max(h.invuln, h.t >= DODGE.invulnFrom && h.t <= DODGE.invulnTo ? 0.05 : 0);
                this.humanoid.animator.update(dt);
                ctl.position = [ctl.position[0] + h.dodgeDir[0] * speed * dt, ctl.position[1] + h.dodgeDir[1] * speed * dt];
                this.moveCapsule(dt, true);
                if (h.t >= DODGE.total) {
                    h.mode = "free"; h.t = 0; h.buffer = "";
                    ctl.setInput([0, 0]);
                    for (const f of ctl.footLock?.feet ?? []) { f.pinned = false; f.weight = 0; }
                    this.humanoid.root.rotation.set(0, ctl.heading, 0);
                }
                break;
            }
            case "hurt": {
                this.humanoid.animator.update(dt);
                if (h.t >= 0.32) { h.mode = "free"; h.t = 0; h.buffer = ""; ctl.setInput([0, 0]); }
                break;
            }
            case "dead": {
                this.humanoid.animator.update(dt);
                break;
            }
        }
        this.footsteps();
        this.onHeroPose?.(dt);
        this.humanoid.update();
    }

    private footsteps(): void {
        const ctl = this.controller, c = ctl.contact;
        if (this.hero.mode === "free" || this.hero.mode === "light" || this.hero.mode === "heavy") {
            for (let i = 0; i < 2; i++) {
                if (c[i] && !this.contactPrev[i]! && ctl.speed > 0.6) {
                    const p = this.humanoid.animator.bonePosition(i === 0 ? "foot.L" : "foot.R");
                    const s = Math.sin(ctl.heading), co = Math.cos(ctl.heading);
                    this.events.push({ type: "step", pos: [ctl.position[0] + co * p.x + s * p.z, 0, ctl.position[1] - s * p.x + co * p.z], hero: true, kind: "hero" });
                }
            }
        }
        this.contactPrev = [c[0], c[1]];
    }

    /** Moves the physics capsule to where the animation wants the hero, lets it push back against walls, and takes the result as the position. */
    private moveCapsule(dt: number, force = false): void {
        const ctl = this.controller, p = this.character.position;
        void force;
        const vx = (ctl.position[0] - p[0]) / dt, vz = (ctl.position[1] - p[2]) / dt;
        this.character.move({ velocity: [vx, 0, vz] }, dt);
        const q = this.character.position;
        ctl.position = [q[0], q[2]];
        this.syncRoot();
    }

    private aimAt(dt: number, rate: number): void {
        const ctl = this.controller;
        const target = this.attackTarget();
        if (!target) return;
        const want = Math.atan2(target.x - ctl.position[0], target.z - ctl.position[1]);
        const d = wrapAngle(want - ctl.heading);
        ctl.heading += Math.max(-rate * dt, Math.min(rate * dt, d));
    }

    /** The locked enemy, or else the closest one in front of the hero within 3.5 m. */
    private attackTarget(): Enemy | null {
        const locked = this.lockedEnemy;
        if (locked) return locked;
        let best: Enemy | null = null, bd = 3.5;
        const [x, z] = this.controller.position;
        const fx = Math.sin(this.controller.heading), fz = Math.cos(this.controller.heading);
        for (const e of this.enemies) {
            if (e.state === "dead") continue;
            const dx = e.x - x, dz = e.z - z, d = Math.hypot(dx, dz);
            if (d < bd && (dx * fx + dz * fz) / (d || 1) > -0.2) { bd = d; best = e; }
        }
        return best;
    }

    private toggleLock(): void {
        const h = this.hero;
        if (h.lock >= 0) { h.lock = -1; this.events.push({ type: "lock", enemy: -1 }); return; }
        let best = -1, bd = 26;
        const [x, z] = this.controller.position;
        for (const e of this.enemies) {
            if (e.state === "dead") continue;
            const d = Math.hypot(e.x - x, e.z - z);
            if (d < bd) { bd = d; best = e.id; }
        }
        if (best >= 0) { h.lock = best; this.events.push({ type: "lock", enemy: best }); }
    }

    private startAttack(kind: "light" | "heavy", combo: number, wx: number, wz: number, wl: number): void {
        const h = this.hero, ctl = this.controller;
        const spec = kind === "heavy" ? HEAVY : LIGHT[combo]!;
        h.mode = kind; h.t = 0; h.combo = combo; h.didHit = false; h.buffer = ""; h.attack = spec; h.comboGrace = 0;
        h.stamina = Math.max(0, h.stamina - spec.stamina);
        h.staminaDelay = 0.65;
        // face the target, or else the direction of the stick
        const target = this.attackTarget();
        if (target) ctl.heading = Math.atan2(target.x - ctl.position[0], target.z - ctl.position[1]);
        else if (wl > 0.2) ctl.heading = Math.atan2(wx, wz);
        this.events.push({ type: "swing", heavy: kind === "heavy", combo, pos: [ctl.position[0], 1.2, ctl.position[1]] });
    }

    private startDodge(wx: number, wz: number, wl: number): void {
        const h = this.hero, ctl = this.controller;
        h.mode = "dodge"; h.t = 0; h.buffer = ""; h.didHit = false;
        h.stamina = Math.max(0, h.stamina - DODGE.stamina);
        h.staminaDelay = 0.7;
        const dir: [number, number] = wl > 0.2 ? [wx / wl, wz / wl] : [Math.sin(ctl.heading), Math.cos(ctl.heading)];
        h.dodgeDir = dir;
        ctl.heading = Math.atan2(dir[0], dir[1]);
        h.invuln = 0.05;
        this.events.push({ type: "dodge", pos: [ctl.position[0], 0.2, ctl.position[1]] });
    }

    /** The strike of the current attack: damages every enemy in reach and in front, breaks props (heavy). */
    private applyAttack(heavy: boolean): void {
        const h = this.hero, a = h.attack, ctl = this.controller;
        h.didHit = true;
        const [x, z] = ctl.position;
        const fx = Math.sin(ctl.heading), fz = Math.cos(ctl.heading);
        let stop = 0, shake = 0;
        for (const e of this.enemies) {
            if (e.state === "dead") continue;
            const dx = e.x - x, dz = e.z - z, d = Math.hypot(dx, dz);
            const reach = a.range + ENEMY_TYPES[e.kind].radius;
            if (d > reach || (d > 0.7 && (dx * fx + dz * fz) / d < a.arc)) continue;
            const finisher = !heavy && h.combo === LIGHT.length - 1;
            this.damageEnemy(e, a.damage, [dx / (d || 1), dz / (d || 1)], a.knock, a.stagger, heavy || finisher, heavy);
            stop = Math.max(stop, a.hitstop + ((e.state as EnemyState) === "dead" ? 0.06 : 0));
            shake = Math.max(shake, a.shake);
        }
        if (heavy) {
            for (const p of this.props) {
                if (p.broken) continue;
                const spec = PROPS[p.index]!;
                const px = Math.max(spec.position[0] - spec.half[0], Math.min(x, spec.position[0] + spec.half[0]));
                const pz = Math.max(spec.position[2] - spec.half[2], Math.min(z, spec.position[2] + spec.half[2]));
                const dx = px - x, dz = pz - z, d = Math.hypot(dx, dz);
                if (d > a.range || (d > 0.5 && (dx * fx + dz * fz) / d < a.arc)) continue;
                this.damageProp(p, 1, [px, Math.min(1.2, spec.position[1]), pz], 7 + a.knock);
                stop = Math.max(stop, 0.07);
                shake = Math.max(shake, 0.4);
            }
        }
        if (stop > 0) this.hitstop = Math.max(this.hitstop, stop);
        this.shake = Math.max(this.shake, shake);
    }

    private damageEnemy(e: Enemy, damage: number, dir: [number, number], knock: number, stagger: number, interrupts: boolean, heavy: boolean): void {
        const t = ENEMY_TYPES[e.kind];
        e.hp -= damage;
        e.sinceHit = 0;
        e.alerted = true;
        if (e.state === "patrol") e.state = "chase";
        this.combo++;
        this.bestCombo = Math.max(this.bestCombo, this.combo);
        this.comboTimer = 2.6;
        const killed = e.hp <= 0;
        const staggers = killed || !t.poise || interrupts;
        this.events.push({ type: "hit", enemy: e.id, kind: e.kind, pos: [e.x, e.kind === "drone" ? 1.6 : 1.2, e.z], dir, heavy, damage, killed, stagger: staggers });
        if (killed) {
            e.hp = 0;
            e.state = "dead";
            e.deadT = 0;
            this.crowd.removeAgent(e.agent);
            this.kills++;
            this.score += t.score * Math.max(1, Math.min(5, 1 + Math.floor(this.combo / 3)));
            this.events.push({ type: "death", enemy: e.id, kind: e.kind, pos: [e.x, e.kind === "drone" ? 1.6 : 0, e.z] });
            e.vx = dir[0] * 3; e.vz = dir[1] * 3;
            return;
        }
        if (staggers) {
            e.state = "hurt";
            e.t = 0;
            e.hurtTime = stagger;
            e.struck = false;
            this.knockback(e, dir, knock);
        }
        // the others hear the fight
        for (const o of this.enemies) if (o.state === "patrol" && Math.hypot(o.x - e.x, o.z - e.z) < 9) o.alerted = true;
    }

    /** Pushes an enemy away: the agent is put back on the mesh at the new place (the crowd has no impulses). */
    private knockback(e: Enemy, dir: [number, number], distance: number): void {
        const t = ENEMY_TYPES[e.kind];
        const to: V3 = [e.x + dir[0] * distance, 0, e.z + dir[1] * distance];
        const r = this.nav.raycast([e.x, 0, e.z], to);
        const p = r.hit ? r.point : to;
        this.crowd.removeAgent(e.agent);
        e.agent = this.crowd.addAgent({ position: p, maxSpeed: t.speed * 0.45, radius: t.radius, height: 1.8, maxAcceleration: 14, separationWeight: 2 });
        e.x = p[0]; e.z = p[2];
        this.agentPos.set(e.agent, [e.x, e.z, 0, 0]);
    }

    private hurtHero(damage: number, from: [number, number], pos: V3): boolean {
        const h = this.hero;
        if (h.invuln > 0 || h.mode === "dead" || this.state !== "playing") {
            if (h.mode === "dodge") this.events.push({ type: "dodged", pos });
            return false;
        }
        h.hp = Math.max(0, h.hp - damage);
        h.invuln = 0.7;
        this.combo = 0; this.comboTimer = 0;
        const d = Math.hypot(from[0], from[1]) || 1;
        this.events.push({ type: "hurt", damage, pos: [this.controller.position[0], 1.2, this.controller.position[1]], dir: [from[0] / d, from[1] / d] });
        this.hitstop = Math.max(this.hitstop, 0.06);
        this.shake = Math.max(this.shake, 0.5);
        if (h.hp <= 0) { h.mode = "dead"; h.t = 0; h.lock = -1; }
        else { h.mode = "hurt"; h.t = 0; h.buffer = ""; this.controller.setInput([0, 0]); }
        return true;
    }

    // ---- enemies ----------------------------------------------------------------------------------------------------------------------

    private toward(e: Enemy, tx: number, tz: number, rate: number, dt: number): void {
        const want = Math.atan2(tx - e.x, tz - e.z);
        const d = wrapAngle(want - e.heading);
        e.heading += Math.max(-rate * dt, Math.min(rate * dt, d));
    }

    private goTo(e: Enemy, x: number, z: number): void {
        const p = this.nav.nearest([x, 0, z], [3, 6, 3]);
        if (p) this.crowd.setTarget(e.agent, p);
    }

    private stepEnemy(e: Enemy, dt: number): void {
        if (e.state === "dead") { e.deadT += dt; return; }
        const T = ENEMY_TYPES[e.kind], hero = this.hero;
        const [hx, hz] = this.controller.position;
        const dx = hx - e.x, dz = hz - e.z, dist = Math.hypot(dx, dz);
        e.cooldown = Math.max(0, e.cooldown - dt);
        const heroAlive = hero.mode !== "dead" && this.state === "playing";
        const speed = Math.hypot(e.vx, e.vz);
        // footsteps: one per stride of walking
        if (e.state !== "attack" && e.state !== "hurt" && e.kind !== "drone") {
            e.stride += speed * dt;
            if (e.stride > 1.35) { e.stride = 0; if (dist < 28) this.events.push({ type: "step", pos: [e.x, 0, e.z], hero: false, kind: e.kind }); }
        }
        switch (e.state) {
            case "patrol": {
                if (heroAlive && (dist < T.aggro || e.alerted)) { e.state = "chase"; break; }
                e.t -= dt;
                if (e.t <= 0 || (speed < 0.1 && e.t < 3)) {
                    e.t = 6 + (e.id % 3);
                    const w = PATROL[e.patrol % PATROL.length]!;
                    e.patrol++;
                    this.goTo(e, w[0], w[1]);
                }
                if (speed > 0.3) this.toward(e, e.x + e.vx, e.z + e.vz, 4, dt);
                break;
            }
            case "chase": {
                if (!heroAlive) { this.crowd.stop(e.agent); break; }
                if (this.frame % 12 === e.id % 12) this.navHero = this.nav.nearest([hx, 0, hz], [4, 8, 4]) ?? this.navHero;
                if (T.ranged) { this.chaseRanged(e, T, dist, dx, dz, dt); break; }
                if (speed > 0.3) this.toward(e, e.x + e.vx, e.z + e.vz, 6, dt);
                if (dist < 3.6) this.toward(e, hx, hz, 6, dt);
                const attackers = this.enemies.filter((o) => o.state === "attack" && !ENEMY_TYPES[o.kind].ranged).length;
                if (dist <= T.range && e.cooldown <= 0 && attackers < MAX_ATTACKERS) {
                    this.beginEnemyAttack(e, T);
                } else if (this.frame % 12 === e.id % 12) {
                    // when two are already attacking, the rest wait just out of reach
                    if (attackers >= MAX_ATTACKERS && dist < 4.2) this.crowd.stop(e.agent);
                    else this.crowd.setTarget(e.agent, this.navHero);
                }
                break;
            }
            case "attack": {
                e.t += dt;
                if (T.ranged) {
                    if (e.t < T.windup) this.toward(e, hx, hz, 8, dt);
                    if (!e.struck && e.t >= T.windup) { e.struck = true; this.fire(e, T); }
                } else {
                    if (e.t < T.windup * 0.75) this.toward(e, hx, hz, 7, dt);
                    if (!e.struck && e.t >= T.windup) { e.struck = true; this.meleeStrike(e, T, dist); }
                }
                if (e.t >= T.windup + T.recover) { e.state = "chase"; e.cooldown = T.cooldown; }
                break;
            }
            case "hurt": {
                e.t += dt;
                if (e.t >= e.hurtTime) { e.state = "chase"; e.cooldown = Math.max(e.cooldown, 0.3); }
                break;
            }
        }
    }

    private beginEnemyAttack(e: Enemy, T: EnemyType): void {
        e.state = "attack"; e.t = 0; e.struck = false;
        this.crowd.stop(e.agent);
        this.events.push({ type: "windup", enemy: e.id, kind: e.kind, pos: [e.x, e.kind === "drone" ? 1.6 : 1.3, e.z] });
        void T;
    }

    private chaseRanged(e: Enemy, T: EnemyType, dist: number, dx: number, dz: number, dt: number): void {
        this.toward(e, e.x + dx, e.z + dz, 5, dt);
        if (e.cooldown <= 0 && dist < 13 && dist > 3) { this.beginEnemyAttack(e, T); return; }
        if (this.frame % 12 !== e.id % 12) return;
        const nx = dx / (dist || 1), nz = dz / (dist || 1);
        if (dist < 5.5) this.goTo(e, e.x - nx * 4, e.z - nz * 4);
        else if (dist > 10) this.crowd.setTarget(e.agent, this.navHero);
        else this.goTo(e, e.x - nz * e.strafe * 3.5, e.z + nx * e.strafe * 3.5);
        if (this.frame % 180 < 12) e.strafe = this.rng.next() < 0.5 ? -1 : 1;
    }

    private meleeStrike(e: Enemy, T: EnemyType, dist: number): void {
        const [hx, hz] = this.controller.position;
        const fx = Math.sin(e.heading), fz = Math.cos(e.heading);
        const dx = hx - e.x, dz = hz - e.z;
        const inFront = dist < T.range + 0.5 && (dx * fx + dz * fz) / (dist || 1) > 0.35;
        let hit = false;
        if (inFront) hit = this.hurtHero(T.damage, [dx, dz], [e.x, 1.2, e.z]);
        this.events.push({ type: "strike", enemy: e.id, kind: e.kind, pos: [e.x + fx * 1.0, 1.1, e.z + fz * 1.0], hit });
        // the swing breaks what stands in front of it
        if (T.propDamage > 0) {
            for (const p of this.props) {
                if (p.broken) continue;
                const spec = PROPS[p.index]!;
                const px = Math.max(spec.position[0] - spec.half[0], Math.min(e.x, spec.position[0] + spec.half[0]));
                const pz = Math.max(spec.position[2] - spec.half[2], Math.min(e.z, spec.position[2] + spec.half[2]));
                const pdx = px - e.x, pdz = pz - e.z, d = Math.hypot(pdx, pdz);
                if (d < T.range && (d < 0.5 || (pdx * fx + pdz * fz) / d > 0.3)) this.damageProp(p, T.propDamage, [px, Math.min(1.1, spec.position[1]), pz], 6);
            }
        }
    }

    private fire(e: Enemy, T: EnemyType): void {
        const [hx, hz] = this.controller.position;
        const from: V3 = [e.x, 1.5, e.z], to: V3 = [hx, 1.1, hz];
        const d: V3 = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
        const l = Math.hypot(d[0], d[1], d[2]) || 1;
        const dir: V3 = [d[0] / l, d[1] / l, d[2] / l];
        this.bolts.push({ x: from[0], y: from[1], z: from[2], vx: dir[0] * BOLT_SPEED, vy: dir[1] * BOLT_SPEED, vz: dir[2] * BOLT_SPEED, life: 2.2, damage: T.damage });
        this.events.push({ type: "fire", enemy: e.id, pos: from, dir });
    }

    private stepBolts(dt: number): void {
        const [hx, hz] = this.controller.position;
        for (let i = this.bolts.length - 1; i >= 0; i--) {
            const b = this.bolts[i]!;
            b.x += b.vx * dt; b.y += b.vy * dt; b.z += b.vz * dt;
            b.life -= dt;
            let gone = b.life <= 0;
            if (!gone && Math.hypot(b.x - hx, b.z - hz) < 0.55 && b.y > 0.1 && b.y < 1.9) {
                const hit = this.hurtHero(b.damage, [b.vx, b.vz], [b.x, b.y, b.z]);
                if (hit) { this.events.push({ type: "boltHit", pos: [b.x, b.y, b.z], target: "hero" }); gone = true; }
            }
            if (!gone) {
                for (const p of this.props) {
                    if (p.broken) continue;
                    const s = PROPS[p.index]!;
                    if (Math.abs(b.x - s.position[0]) < s.half[0] && Math.abs(b.z - s.position[2]) < s.half[2] && b.y < s.position[1] + s.half[1]) {
                        this.damageProp(p, 1, [b.x, b.y, b.z], 5);
                        this.events.push({ type: "boltHit", pos: [b.x, b.y, b.z], target: "prop" });
                        gone = true;
                        break;
                    }
                }
            }
            if (!gone) {
                const wall = Math.abs(b.x) > ARENA_HALF - 0.2 || Math.abs(b.z) > ARENA_HALF - 0.2 || b.y < 0.02
                    || COLUMNS.some((c) => Math.hypot(b.x - c.x, b.z - c.z) < c.radius);
                if (wall) { this.events.push({ type: "boltHit", pos: [b.x, Math.max(0.05, b.y), b.z], target: "wall" }); gone = true; }
            }
            if (gone) this.bolts.splice(i, 1);
        }
    }

    // ---- props ------------------------------------------------------------------------------------------------------------------------

    private damageProp(p: Prop, amount: number, point: V3, speed: number): void {
        if (p.broken) return;
        p.damage += amount;
        p.sinceHit = 0;
        const broke = p.damage >= p.toughness;
        this.events.push({ type: "propHit", prop: p.index, kind: p.kind, pos: point, broke });
        if (!broke) return;
        p.broken = true;
        this.alive[p.index] = false;
        const d = p.destructible;
        d.shatter(point, speed);
        // Destructible uses Math.random for the spin; set the velocities again from the seeded generator so that a replay breaks the same way
        for (const body of d.bodies) this.scatter(body, point, speed);
        const s = PROPS[p.index]!;
        this.pendingNav.push({ min: [s.position[0] - s.half[0] - 2, -1, s.position[2] - s.half[2] - 2], max: [s.position[0] + s.half[0] + 2, 6, s.position[2] + s.half[2] + 2] });
        this.events.push({ type: "propBreak", prop: p.index, kind: p.kind, pos: [s.position[0], s.position[1], s.position[2]] });
        this.shake = Math.max(this.shake, 0.3);
    }

    private scatter(body: RigidBody, point: V3, speed: number): void {
        const s = body.state.position ?? [0, 0, 0];
        let dx = s[0]! - point[0], dy = s[1]! - point[1], dz = s[2]! - point[2];
        const dist = Math.hypot(dx, dy, dz) || 1;
        dx /= dist; dy /= dist; dz /= dist;
        const k = speed / (1 + dist * 0.6);
        body.setVelocity([dx * k, dy * k + 0.35 * k, dz * k], [(this.rng.next() - 0.5) * k * 1.5, (this.rng.next() - 0.5) * k * 1.5, (this.rng.next() - 0.5) * k * 1.5]);
    }

    private stepProps(dt: number): void {
        for (const p of this.props) {
            if (!p.broken) continue;
            p.age += dt;
            const d = p.destructible;
            if (p.age > 7.5 && d.bodies.length > 0) {
                // the pieces are at rest by now: take their bodies out and shrink them away
                for (const b of d.bodies) b.remove();
                d.bodies.length = 0;
            }
            if (p.age > 7.5) {
                const k = Math.max(0, 1 - (p.age - 7.5) / 0.9);
                for (const m of d.meshes) m.scale.setScalar(k);
                if (k === 0 && d.meshes.length > 0) d.dispose();
            }
        }
        if (this.pendingNav.length > 0) {
            const soup = levelTriangles(this.alive);
            for (const r of this.pendingNav) this.nav.rebuild(soup, r.min, r.max);
            this.pendingNav.length = 0;
        }
    }

    // ---- state ------------------------------------------------------------------------------------------------------------------------

    /** A plain summary of the simulation state (state hashes, tests). Numbers are rounded so that the text is stable. */
    snapshot(): Record<string, unknown> {
        const h = this.hero;
        return {
            frame: this.frame, state: this.state, score: this.score, kills: this.kills, combo: this.combo, yaw: r3(this.yaw), hitstop: r3(this.hitstop),
            hero: {
                mode: h.mode, t: r3(h.t), hp: r3(h.hp), stamina: r3(h.stamina), invuln: r3(h.invuln), lock: h.lock, c: h.combo,
                x: r3(this.controller.position[0]), z: r3(this.controller.position[1]), heading: r3(this.controller.heading), speed: r3(this.controller.speed), clip: this.controller.clipName,
            },
            enemies: this.enemies.map((e) => ({ k: e.kind, s: e.state, hp: e.hp, x: r3(e.x), z: r3(e.z) })),
            props: this.props.map((p) => (p.broken ? 2 : p.damage > 0 ? 1 : 0)),
            bolts: this.bolts.length,
            rng: this.rng.state[0],
        };
    }

    dispose(): void {
        this.crowd.dispose();
        this.nav.dispose();
        this.physics.dispose();
    }
}
