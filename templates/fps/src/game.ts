// First-person shooter rules without any rendering: a character with mouse look, a gun that fires rays, and targets (physics boxes)
// that get knocked around and break. Tests, replays and `nova sim` run this same code.
import { Character, Physics, RigidBody, random, type Vec3 } from "nova";

export interface Controls {
    /** -1..1, positive = right. */
    moveX: number;
    /** -1..1, positive = forward. */
    moveZ: number;
    jump: boolean;
    fire: boolean;
    reload: boolean;
}

export const NO_CONTROLS: Controls = { moveX: 0, moveZ: 0, jump: false, fire: false, reload: false };

export interface Target {
    body: RigidBody;
    hp: number;
}

export type GameState = "playing" | "won" | "timeout";

export const MAGAZINE = 12;
export const RELOAD_TIME = 1.2;
export const FIRE_INTERVAL = 0.15;
export const KILLS_TO_WIN = 8;
export const TIME_LIMIT = 60;
/** The character lives on its own layer so that its shots do not hit itself. */
const PLAYER_LAYER = 1;
const SHOT_MASK = 0xffff & ~(1 << PLAYER_LAYER);
const EYE_HEIGHT = 1.6;
const WALK_SPEED = 6;

export class Game {
    readonly physics = new Physics({ autoStep: false });
    readonly character: Character;
    readonly targets = new Map<number, Target>();
    ammo = MAGAZINE;
    kills = 0;
    shots = 0;
    hits = 0;
    state: GameState = "playing";
    timeLeft = TIME_LIMIT;
    /** Counts down while reloading; the gun cannot fire until it is 0. */
    reloading = 0;
    private cooldown = 0;
    /** Set for one step: what happened (sounds and effects read it). */
    events: Array<"shot" | "hit" | "kill" | "empty" | "reload" | "jump"> = [];
    /** Where the last shot ended (for a tracer or an impact mark), or null. */
    lastShot: { from: Vec3; to: Vec3; hit: boolean } | null = null;

    constructor(options: { targets?: number } = {}) {
        const wall = (x: number, y: number, z: number, hx: number, hy: number, hz: number): void => {
            this.physics.addBody({ shape: "box", motion: "static", halfExtents: [hx, hy, hz], position: [x, y, z], friction: 0.8 });
        };
        wall(0, -0.5, 0, 25, 0.5, 25);          // floor
        wall(0, 2, -25.5, 25, 2, 0.5);          // walls
        wall(0, 2, 25.5, 25, 2, 0.5);
        wall(-25.5, 2, 0, 0.5, 2, 25);
        wall(25.5, 2, 0, 0.5, 2, 25);
        wall(0, 1, -8, 3, 1, 0.5);              // cover
        wall(-9, 1, 4, 0.5, 1, 3);
        wall(9, 1, 4, 0.5, 1, 3);
        this.character = this.physics.addCharacter({ position: [0, 0.05, 12], radius: 0.35, height: 1.8, layer: PLAYER_LAYER });
        for (let i = 0; i < (options.targets ?? 6); i++) this.spawnTarget();
    }

    get eye(): Vec3 {
        const p = this.character.position;
        return [p[0], p[1] + EYE_HEIGHT, p[2]];
    }

    get position(): Vec3 { return this.character.position; }

    private spawnTarget(): void {
        const x = random.range(-20, 20), z = random.range(-20, -4);
        const body = this.physics.addBody({ shape: "box", halfExtents: [0.4, 0.4, 0.4], position: [x, 0.4, z], density: 300 });
        this.targets.set(body.id, { body, hp: 2 });
    }

    /** Unit vector of the look direction (yaw 0 = towards -z, positive pitch looks up). */
    static direction(yaw: number, pitch: number): Vec3 {
        return [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
    }

    step(dt: number, controls: Controls, yaw: number, pitch: number): void {
        this.events = [];
        this.lastShot = null;
        if (this.state !== "playing") controls = NO_CONTROLS;
        else {
            this.timeLeft = Math.max(0, this.timeLeft - dt);
            if (this.timeLeft === 0) this.state = "timeout";
        }
        this.cooldown = Math.max(0, this.cooldown - dt);

        const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
        let vx = fx * controls.moveZ + rx * controls.moveX, vz = fz * controls.moveZ + rz * controls.moveX;
        const len = Math.hypot(vx, vz);
        if (len > 1) { vx /= len; vz /= len; }
        const wasOnGround = this.character.state.onGround;
        const s = this.character.move({ velocity: [vx * WALK_SPEED, 0, vz * WALK_SPEED], jumpSpeed: controls.jump ? 5.5 : 0, airControl: 0.3 }, dt);
        if (controls.jump && wasOnGround && !s.onGround) this.events.push("jump");

        if (this.reloading > 0) {
            this.reloading = Math.max(0, this.reloading - dt);
            if (this.reloading === 0) this.ammo = MAGAZINE;
        } else if ((controls.reload && this.ammo < MAGAZINE) || (controls.fire && this.ammo === 0 && this.cooldown === 0)) {
            this.reloading = RELOAD_TIME;
            this.events.push("reload");
        } else if (controls.fire && this.cooldown === 0) {
            this.fire(yaw, pitch);
        }
        this.physics.step(dt);
        // A target that fell out of the arena is replaced.
        for (const [id, t] of this.targets) {
            if (t.body.state.position![1]! < -5) { this.targets.delete(id); t.body.remove(); this.spawnTarget(); }
        }
    }

    private fire(yaw: number, pitch: number): void {
        this.cooldown = FIRE_INTERVAL;
        this.ammo--;
        this.shots++;
        this.events.push("shot");
        const from = this.eye, dir = Game.direction(yaw, pitch);
        const hit = this.physics.raycast(from, dir, 100, { layerMask: SHOT_MASK });
        const to: Vec3 = hit ? hit.point : [from[0] + dir[0] * 100, from[1] + dir[1] * 100, from[2] + dir[2] * 100];
        this.lastShot = { from, to, hit: !!hit };
        const target = hit?.body ? this.targets.get(hit.body.id) : undefined;
        if (!hit || !target) return;
        this.hits++;
        this.events.push("hit");
        hit.body!.applyImpulse([dir[0] * 40, dir[1] * 40 + 10, dir[2] * 40], hit.point);
        if (--target.hp <= 0) {
            this.targets.delete(hit.body!.id);
            hit.body!.remove();
            this.kills++;
            this.events.push("kill");
            if (this.kills >= KILLS_TO_WIN) this.state = "won";
            else this.spawnTarget();
        }
    }

    snapshot(): Record<string, unknown> {
        const r = (n: number): number => Math.round(n * 1000) / 1000;
        const p = this.character.position;
        return {
            state: this.state, ammo: this.ammo, kills: this.kills, shots: this.shots, hits: this.hits, time: r(this.timeLeft),
            position: [r(p[0]), r(p[1]), r(p[2])], targets: this.targets.size,
        };
    }

    dispose(): void {
        this.physics.dispose();
    }
}
