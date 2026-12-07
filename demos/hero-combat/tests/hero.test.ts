// The hero without a window: motion matching of the movement (a stance foot must not slide more than 2 cm), the combat rules and the break rules.
import { fs } from "nova";
import { describe, expect, it } from "nova/test";
import { DT, fighter, makeGame, play, toward } from "./harness";
import { NO_CONTROLS } from "../src/game";
import type { Controls, Game } from "../src/game";

function report(name: string, data: unknown): void {
    fs.writeFile(`.nova/test-${name}.json`, JSON.stringify(data));
}

function footSlide(game: Game, frames: number, script: (f: number) => Partial<Controls>): { slide: number; clips: string[]; maxSpeed: number } {
    const seg: Array<{ x: number; z: number } | null> = [null, null];
    const clips = new Set<string>();
    let slide = 0, maxSpeed = 0;
    for (let f = 0; f < frames; f++) {
        game.step(DT, { ...NO_CONTROLS, ...script(f) });
        const ctl = game.controller;
        clips.add(ctl.clipName);
        maxSpeed = Math.max(maxSpeed, ctl.speed);
        const c = Math.cos(ctl.heading), s = Math.sin(ctl.heading);
        (["foot.L", "foot.R"] as const).forEach((n, k) => {
            const p = game.humanoid.animator.bonePosition(n);
            const wx = ctl.position[0] + c * p.x + s * p.z, wz = ctl.position[1] - s * p.x + c * p.z;
            const foot = ctl.footLock!.feet[k]!;
            if (ctl.contact[k] && foot.weight >= 0.999) {
                if (!seg[k]) seg[k] = { x: wx, z: wz };
                slide = Math.max(slide, Math.hypot(wx - seg[k]!.x, wz - seg[k]!.z));
            } else seg[k] = null;
        });
    }
    return { slide, clips: [...clips], maxSpeed };
}

describe("movement", () => {
    it("walks, turns, runs and stops by motion matching with stance feet sliding under 2 cm", () => {
        const game = makeGame({ enemies: 0 });
        const yaw = Math.PI;
        // 0.5 s still, 1.5 s walk to the right, 1 s walk forward, 2.2 s run to the right, 1.5 s stop (all in open floor; a turn on the spot from standstill is a known limit of the character system and not tested)
        const script = (f: number): Partial<Controls> => {
            const t = f / 60;
            if (t < 0.5) return { yaw };
            if (t < 2) return { yaw, moveX: 1 };
            if (t < 3) return { yaw, moveZ: 1 };
            if (t < 5.2) return { yaw, moveX: 1, run: true };
            return { yaw };
        };
        const r = footSlide(game, 7.5 * 60, script);
        report("move", { ...r, end: game.snapshot().hero });
        expect(r.slide).toBeLessThan(0.02);
        expect(r.maxSpeed).toBeGreaterThan(3);
        expect(r.clips.some((c) => c.startsWith("stop"))).toBe(true);
        game.dispose();
    });
    it("moves relative to the camera and stays inside the walls", () => {
        const game = makeGame({ enemies: 0 });
        const z0 = game.position[1];
        play(game, 120, [{ at: 0, hold: { yaw: Math.PI, moveZ: 1, run: true } }]);
        expect(z0 - game.position[1]).toBeGreaterThan(4);      // facing -z
        play(game, 60 * 12, [{ at: 0, hold: { yaw: Math.PI / 2, moveZ: 1, run: true } }]);   // camera looks along +x
        expect(game.position[0]).toBeGreaterThan(10);
        expect(game.position[0]).toBeLessThan(21);
        game.dispose();
    });
});

describe("combat", () => {
    it("a fighter kills an enemy with a combo, the hero lives and the replay repeats exactly", () => {
        const run = (): { snap: string; kills: number; hp: number; best: number; hash: string } => {
            const game = makeGame({ seed: 5, enemies: 1 });
            // the grunt starts far away: bring it close
            const e = game.enemies[0]!;
            game.crowd.removeAgent(e.agent);
            e.agent = game.crowd.addAgent({ position: [0, 0, 5], maxSpeed: 1.3, radius: 0.4, height: 1.8 });
            e.x = 0; e.z = 5;
            for (let f = 0; f < 60 * 25 && game.state === "playing"; f++) game.step(DT, fighter(game, f));
            const out = { snap: JSON.stringify(game.snapshot()), kills: game.kills, hp: game.hero.hp, best: game.bestCombo, hash: game.physics.stateHash() + game.crowd.stateHash() };
            game.dispose();
            return out;
        };
        const a = run();
        report("combat", { kills: a.kills, hp: a.hp, best: a.best, snap: JSON.parse(a.snap) });
        expect(a.kills).toBe(1);
        expect(a.hp).toBeGreaterThan(0);
        expect(a.best).toBeGreaterThanOrEqual(3);
        const b = run();
        expect(b.snap).toBe(a.snap);
        expect(b.hash).toBe(a.hash);
    });
    it("a dodge roll is invulnerable for a while and costs stamina; three light strikes chain into a combo", () => {
        const game = makeGame({ enemies: 0 });
        play(game, 10, []);
        const s0 = game.hero.stamina;
        let inv = 0, roll = 0;
        play(game, 40, [{ at: 0, hold: { yaw: Math.PI, moveZ: 1 }, press: ["dodge"] }], () => { if (game.hero.mode === "dodge") roll++; if (game.hero.invuln > 0) inv++; });
        expect(roll).toBeGreaterThan(25);
        expect(inv).toBeGreaterThan(15);
        expect(game.hero.stamina).toBeLessThan(s0);
        play(game, 120, []);
        const seen = new Set<number>();
        play(game, 90, [{ at: 0, press: ["light"] }, { at: 14, press: ["light"] }, { at: 30, press: ["light"] }], () => { if (game.hero.mode === "light") seen.add(game.hero.combo); });
        expect([...seen].sort()).toEqual([0, 1, 2]);
        game.dispose();
    });
    it("Tab locks the nearest enemy and releases it", () => {
        const game = makeGame({ enemies: 7 });
        play(game, 2, []);
        let locked = -2;
        play(game, 2, [{ at: 0, press: ["lock"] }], () => { locked = game.hero.lock; });
        expect(locked).toBeGreaterThanOrEqual(0);
        const near = game.enemies.map((e) => Math.hypot(e.x - game.position[0], e.z - game.position[1]));
        expect(near[locked]).toBe(Math.min(...near));
        play(game, 2, [{ at: 0, press: ["lock"] }]);
        expect(game.hero.lock).toBe(-1);
        game.dispose();
    });
    it("enemies patrol, chase, attack the hero and shoot", () => {
        const game = makeGame({ seed: 3 });
        const seen = new Set<string>();
        let bolts = 0;
        for (let f = 0; f < 60 * 40; f++) {
            game.step(DT, { ...NO_CONTROLS, yaw: Math.PI });
            for (const e of game.enemies) seen.add(`${e.kind}:${e.state}`);
            bolts = Math.max(bolts, game.bolts.length);
            if (game.state !== "playing") break;
        }
        report("ai", { seen: [...seen], bolts, hp: game.hero.hp, state: game.state });
        expect(seen.has("grunt:patrol")).toBe(true);
        expect(seen.has("grunt:chase")).toBe(true);
        expect(seen.has("grunt:attack") || seen.has("brute:attack")).toBe(true);
        expect(seen.has("drone:attack")).toBe(true);
        expect(bolts).toBeGreaterThan(0);
        expect(game.hero.hp).toBeLessThan(100);
        game.dispose();
    });
});

describe("destruction", () => {
    it("a heavy attack breaks a crate into pieces that fall, and the pieces disappear later", () => {
        const game = makeGame({ enemies: 0 });
        const crate = game.props[0]!;       // crate at (-4.5, 5.5)
        let broke = false;
        for (let f = 0; f < 60 * 8 && !crate.broken; f++) {
            const d = Math.hypot(-4.5 - game.position[0], 5.5 - game.position[1]);
            const c: Controls = { ...NO_CONTROLS, ...toward(game, -4.5, 5.5) };
            if (d < 1.9) { c.moveZ = 0; c.run = false; if (f % 70 === 0) c.heavy = true; }
            game.step(DT, c);
            if (game.events.some((e) => e.type === "propBreak")) broke = true;
        }
        expect(broke).toBe(true);
        expect(crate.broken).toBe(true);
        const bodies = crate.destructible.bodies.length;
        expect(bodies).toBeGreaterThan(8);
        const y0 = crate.destructible.bodies.map((b) => b.state.position![1]!);
        play(game, 30, [{ at: 0, hold: { yaw: Math.PI } }], () => game.physics.sync());
        const moved = crate.destructible.bodies.filter((b, i) => Math.abs(b.state.position![1]! - y0[i]!) > 0.05).length;
        report("break", { bodies, moved, stats: game.physics.stats() });
        expect(moved).toBeGreaterThan(3);
        expect(game.props[1]!.broken).toBe(false);
        play(game, 60 * 10, [{ at: 0, hold: { yaw: Math.PI } }]);
        expect(crate.destructible.meshes.length).toBe(0);
        game.dispose();
    });
    it("a light attack only chips: props need a heavy blow", () => {
        const game = makeGame({ enemies: 0 });
        for (let f = 0; f < 60 * 6; f++) {
            const d = Math.hypot(-4.5 - game.position[0], 5.5 - game.position[1]);
            const c: Controls = { ...NO_CONTROLS, ...toward(game, -4.5, 5.5) };
            if (d < 1.9) { c.moveZ = 0; c.light = f % 25 === 0; }
            game.step(DT, c);
        }
        expect(game.props[0]!.broken).toBe(false);
        game.dispose();
    });
});
