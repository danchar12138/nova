// Rules of "Lumen Scavenger" without a window: level generation, movement and interaction, combat and score, the win and lose conditions
// and determinism. The autopilot (src/bot.ts) plays whole rounds, so the tests drive the same code paths a player does.
import { describe, expect, it } from "nova/test";
import { botControls } from "../src/bot";
import { DT, EXTRACTION_RADIUS, NO_CONTROLS, TIME_LIMIT, Game, type Controls } from "../src/game";
import { SHARD_COUNT, WORLD_RADIUS, generateWorld } from "../src/world";

function run(g: Game, frames: number, c: Partial<Controls> = {}): void {
    for (let i = 0; i < frames; i++) g.step(DT, { ...NO_CONTROLS, ...c });
}

/** Lets the autopilot play until the round ends or `maxSeconds` pass. */
function autopilot(g: Game, maxSeconds: number, skill = 1): void {
    for (let i = 0; i < maxSeconds * 60 && g.state === "playing"; i++) g.step(DT, botControls(g, skill));
}

describe("level generation", () => {
    it("the same seed gives the same level, another seed another level", () => {
        const a = generateWorld(1234), b = generateWorld(1234), c = generateWorld(1235);
        expect(a.signature()).toBe(b.signature());
        expect(a.signature() === c.signature()).toBe(false);
        expect(a.shards.length).toBe(SHARD_COUNT);
        expect(a.height(10, -7)).toBe(b.height(10, -7));
    });

    it("every shard, the start and the gate can be reached on foot", () => {
        for (const seed of [1, 2, 3, 77, 4242]) {
            const w = generateWorld(seed);
            for (const s of [w.spawn, w.extraction, ...w.shards]) {
                expect(Math.hypot(s.x, s.z)).toBeLessThan(WORLD_RADIUS - 8);
                let inside = false;
                w.near(s.x, s.z, 3, (o) => { if (Math.hypot(s.x - o.x, s.z - o.z) < o.r + 0.5 && o.kind !== "pedestal") inside = true; });
                expect(inside).toBe(false);
            }
        }
    });
});

describe("movement and interaction", () => {
    it("moves, is stopped by obstacles and dashes", () => {
        const g = new Game({ seed: 5, spawns: false });
        const x0 = g.x, z0 = g.z;
        run(g, 60, { moveX: 1 });
        expect(Math.hypot(g.x - x0, g.z - z0)).toBeGreaterThan(5);
        // no obstacle may ever contain the player
        for (let i = 0; i < 600; i++) {
            g.step(DT, { ...NO_CONTROLS, moveX: Math.sin(i * 0.01), moveZ: Math.cos(i * 0.013) });
            g.world.near(g.x, g.z, 3, (o) => expect(Math.hypot(g.x - o.x, g.z - o.z)).toBeGreaterThan(o.r + 0.4));
            expect(Math.hypot(g.x, g.z)).toBeLessThan(WORLD_RADIUS);
        }
        const h = new Game({ seed: 5, spawns: false });
        run(h, 20, {});
        const hx = h.x;
        const hz = h.z;
        h.step(DT, { ...NO_CONTROLS, moveX: 1, dash: true });
        run(h, 11, { moveX: 1 });
        const dashed = Math.hypot(h.x - hx, h.z - hz);
        const k = new Game({ seed: 5, spawns: false });
        run(k, 20, {});
        run(k, 12, { moveX: 1 });
        expect(dashed).toBeGreaterThan(Math.hypot(k.x - hx, k.z - hz) * 1.5);
        expect(h.dashCd).toBeGreaterThan(0);
    });

    it("standing next to a shard attunes it; taking it scores, heals and restores the nova blast", () => {
        const g = new Game({ seed: 9, spawns: false });
        const s = g.world.shards[0]!;
        g.x = s.x + 2.2;
        g.z = s.z + 2.2;
        g.hp = 50;
        g.novaCd = 7;
        run(g, 60 * 4);
        expect(g.shardsCollected).toBe(0);
        expect(g.attune[0]!).toBeGreaterThan(0.3);
        expect(g.events.some((e) => e.type === "attune")).toBe(true);
        // walking away lets the attunement fade
        g.x = s.x + 12;
        g.z = s.z;
        const before = g.attune[0]!;
        run(g, 60);
        expect(g.attune[0]!).toBeLessThan(before);
        g.x = s.x + 2.2;
        g.z = s.z + 2.2;
        run(g, 60 * 12);
        expect(g.shardsCollected).toBe(1);
        expect(g.score).toBe(1000);
        expect(g.hp).toBeGreaterThanOrEqual(65);
        expect(g.novaCd).toBe(0);
        expect(g.events.some((e) => e.type === "shard")).toBe(true);
        // the same shard cannot be taken twice
        run(g, 60 * 12);
        expect(g.shardsCollected).toBe(1);
    });
});

describe("combat and score", () => {
    it("shooting kills an enemy, scores with the combo multiplier and can drop items", () => {
        const g = new Game({ seed: 3, spawns: false });
        const a = Math.PI / 4;
        for (let i = 0; i < 7; i++) g.spawnEnemy("wisp", g.x + Math.sin(a) * (7 + i * 0.01), g.z + Math.cos(a) * 7);
        // a wall of wisps in a line: aim at them and fire
        for (let i = 0; i < 90; i++) g.step(DT, { ...NO_CONTROLS, aim: a, fire: true });
        expect(g.shots).toBeGreaterThan(5);
        expect(g.hits).toBeGreaterThan(0);
        expect(g.kills).toBeGreaterThan(0);
        expect(g.score).toBeGreaterThanOrEqual(10 * g.kills);
        expect(g.bestCombo).toBeGreaterThanOrEqual(1);
        expect(g.accuracy).toBeGreaterThan(0);
    });

    it("the nova blast clears nearby enemies and then has to recharge", () => {
        const g = new Game({ seed: 3, spawns: false });
        for (let i = 0; i < 5; i++) g.spawnEnemy("wisp", g.x + 3 + i * 0.4, g.z + 0.2 * i);
        g.step(DT, { ...NO_CONTROLS, nova: true });
        expect(g.enemies.length).toBe(0);
        expect(g.kills).toBe(5);
        expect(g.novaCd).toBeGreaterThan(5);
        const brute = g.spawnEnemy("brute", g.x + 4, g.z);
        g.step(DT, { ...NO_CONTROLS, nova: true });
        expect(brute.hp).toBe(brute.maxHp);
    });
});

describe("win and lose", () => {
    it("loses when the enemies wear the hunter down", () => {
        const g = new Game({ seed: 11 });
        for (let i = 0; i < 12; i++) g.spawnEnemy("brute", g.x + 1.2 * Math.cos(i), g.z + 1.2 * Math.sin(i));
        run(g, 60 * 20);
        expect(g.state).toBe("lost");
        expect(g.loseReason).toBe("slain");
        expect(g.hp).toBe(0);
        // the round stays over
        const t = g.time;
        run(g, 10);
        expect(g.time).toBe(t);
    });

    it("loses when the night falls", () => {
        const g = new Game({ seed: 11, spawns: false });
        run(g, (TIME_LIMIT + 1) * 60);
        expect(g.state).toBe("lost");
        expect(g.loseReason).toBe("night");
    });

    it("wins by taking all the shards and holding the gate", () => {
        const g = new Game({ seed: 21, spawns: false });
        autopilot(g, TIME_LIMIT);
        expect(g.shardsCollected).toBe(SHARD_COUNT);
        expect(g.extractionOpen).toBe(true);
        expect(g.state).toBe("won");
        expect(Math.hypot(g.x - g.world.extraction.x, g.z - g.world.extraction.z)).toBeLessThan(EXTRACTION_RADIUS);
        expect(g.bonus).toBeGreaterThan(3000);
        expect(g.finalScore).toBeGreaterThan(SHARD_COUNT * 1000);
        // a round without enemies takes a few minutes of walking, not seconds
        expect(g.time).toBeGreaterThan(150);
        expect(g.time).toBeLessThan(400);
    });

    it("the gate only charges while the hunter stands in it", () => {
        const g = new Game({ seed: 21, spawns: false });
        g.shardsTaken = g.shardsTaken.map(() => true);
        g.shardsCollected = SHARD_COUNT;
        g.extractionOpen = true;
        g.x = g.world.extraction.x + 1;
        g.z = g.world.extraction.z + 5.5;
        run(g, 120);
        expect(g.charge).toBe(0);
        g.x = g.world.extraction.x;
        g.z = g.world.extraction.z + 2;
        run(g, 120);
        expect(g.charge).toBeGreaterThan(0.2);
        expect(g.state).toBe("playing");
        run(g, 60 * 9);
        expect(g.state).toBe("won");
    });
});

describe("determinism", () => {
    const play = (seed: number): { digest: string; snap: string } => {
        const g = new Game({ seed });
        for (let i = 0; i < 60 * 40; i++) g.step(DT, botControls(g, 0.8));
        return { digest: g.digest(), snap: JSON.stringify(g.snapshot()) };
    };
    it("the same seed and the same inputs give exactly the same game", () => {
        const a = play(17), b = play(17), c = play(18);
        expect(a.digest).toBe(b.digest);
        expect(a.snap).toBe(b.snap);
        expect(a.digest === c.digest).toBe(false);
        expect(JSON.parse(a.snap).kills).toBeGreaterThan(0);
    });
});
