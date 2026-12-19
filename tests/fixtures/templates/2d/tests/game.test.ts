// Rules of the platformer, without a window.
import { describe, expect, it } from "nova/test";
import { Game, LEVEL, NO_CONTROLS, type Controls } from "../src/game";

const DT = 1 / 60;

function run(game: Game, frames: number, controls: Partial<Controls>): void {
    for (let i = 0; i < frames; i++) game.step(DT, { ...NO_CONTROLS, ...controls });
}

describe("platformer rules", () => {
    it("the level is a rectangle with a start, a goal and something to collect", () => {
        expect(new Set(LEVEL.map((r) => r.length)).size).toBe(1);
        const g = new Game();
        expect(g.coins.size).toBeGreaterThan(0);
        expect(g.enemies.length).toBeGreaterThan(0);
        expect(g.goal.x).toBeGreaterThan(g.start.x);
    });

    it("stands on the ground and runs right", () => {
        const g = new Game();
        run(g, 30, {});
        expect(g.onGround).toBe(true);
        expect(g.y).toBeCloseTo(g.start.y, 1);
        run(g, 30, { move: 1 });   // half a second, before the first enemy
        expect(g.x).toBeGreaterThan(g.start.x + 2.5);
    });

    it("jumps about two metres high", () => {
        const g = new Game();
        run(g, 30, {});
        let peak = 0;
        for (let i = 0; i < 60; i++) { g.step(DT, { move: 0, jump: i === 0 }); peak = Math.max(peak, g.y - g.start.y); }
        expect(peak).toBeGreaterThan(1.8);
        expect(peak).toBeLessThan(2.6);
    });

    it("falling into the pit costs a life", () => {
        const g = new Game();
        run(g, 400, { move: 1 });   // runs off the edge of the first ground piece
        expect(g.lives).toBeLessThan(3);
    });

    it("collects coins and finishes the level by jumping from platform to platform", () => {
        // A scripted run: right along the ground, jumping at the right places is brittle; instead walk the player to the platform with a
        // teleport and check the rules there.
        const g = new Game();
        g.x = 12.5; g.y = 4;   // on the first platform, among the coins
        run(g, 60, { move: 1 });
        expect(g.score).toBeGreaterThanOrEqual(10);
        g.x = g.goal.x; g.y = g.goal.y;
        run(g, 2, {});
        expect(g.state).toBe("won");
    });

    it("stomping an enemy kills it; touching it from the side hurts", () => {
        const g = new Game();
        const e = g.enemies[0]!;
        g.x = e.x; g.y = e.y + 1.2; g.vy = -5;
        run(g, 6, {});
        expect(e.alive).toBe(false);
        const h = new Game();
        const e2 = h.enemies[0]!;
        h.x = e2.x + 0.3; h.y = e2.y;
        run(h, 2, {});
        expect(h.lives).toBe(2);
    });

    it("the same inputs give the same game", () => {
        const play = (): string => {
            const g = new Game();
            for (let i = 0; i < 600; i++) g.step(DT, { move: i % 200 < 120 ? 1 : -1, jump: i % 45 === 0 });
            return JSON.stringify(g.snapshot());
        };
        expect(play()).toBe(play());
    });
});
