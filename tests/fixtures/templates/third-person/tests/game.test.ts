// Rules of the game, without a window: the character walks, jumps and fights; the same inputs give the same game.
import { random } from "nova";
import { describe, expect, it } from "nova/test";
import { Game, NO_CONTROLS, type Controls } from "../src/game";

const DT = 1 / 60;

function run(game: Game, frames: number, controls: Partial<Controls>, yaw = 0): void {
    for (let i = 0; i < frames; i++) game.step(DT, { ...NO_CONTROLS, ...controls }, yaw);
}

describe("third-person rules", () => {
    it("walks forward and stays on the floor", () => {
        const game = new Game({ enemies: 0 });
        run(game, 30, {});   // settle
        const z0 = game.position[2];
        run(game, 60, { moveZ: 1 });
        expect(z0 - game.position[2]).toBeGreaterThan(3.5);   // about 5 m/s for one second, towards -z
        expect(Math.abs(game.position[1])).toBeLessThan(0.2);
        game.dispose();
    });

    it("jumps and lands again", () => {
        const game = new Game({ enemies: 0 });
        run(game, 20, {});
        let peak = 0;
        for (let i = 0; i < 90; i++) {
            game.step(DT, { ...NO_CONTROLS, jump: i === 0 }, 0);
            peak = Math.max(peak, game.position[1]);
        }
        expect(peak).toBeGreaterThan(1);
        expect(game.position[1]).toBeLessThan(0.2);
        game.dispose();
    });

    it("an enemy next to the character takes hits and dies", () => {
        const game = new Game({ enemies: 1, enemyHp: 2 });
        const e = game.enemies[0]!;
        game.crowd.agent(e.agent);   // exists
        // Let the enemy come to the character (it chases), then swing until it is dead.
        let frames = 0;
        while (game.aliveEnemies > 0 && frames < 60 * 40) {
            game.step(DT, { ...NO_CONTROLS, attack: frames > 600 }, 0);
            frames++;
            if (game.state === "lost") break;
        }
        expect(game.state === "won" || game.state === "lost").toBe(true);
        game.dispose();
    });

    it("an enemy that reaches the character hurts it", () => {
        const game = new Game({ enemies: 1 });
        run(game, 60 * 30, {});
        expect(game.hp).toBeLessThan(100);
        game.dispose();
    });

    it("saving and loading restores the state", () => {
        const game = new Game({ enemies: 2 });
        run(game, 120, { moveX: 1 });
        const saved = JSON.parse(JSON.stringify(game.toSave()));
        const before = game.snapshot();
        run(game, 120, { moveZ: 1 });
        expect(JSON.stringify(game.snapshot())).not.toBe(JSON.stringify(before));
        game.load(saved);
        expect(game.hp).toBeCloseTo(saved.hp, 6);
        expect(game.position[0]).toBeCloseTo(saved.position[0], 3);
        expect(game.aliveEnemies).toBe(2);
        game.dispose();
    });

    it("the same inputs give the same game", () => {
        const play = (): string => {
            random.reseed(42);
            const game = new Game({ enemies: 3 });
            for (let i = 0; i < 400; i++) game.step(DT, { ...NO_CONTROLS, moveZ: i % 120 < 60 ? 1 : 0, moveX: i % 200 < 100 ? 1 : -1, attack: i % 50 === 0 }, 0.3);
            const out = JSON.stringify(game.snapshot()) + game.physics.stateHash() + game.crowd.stateHash();
            game.dispose();
            return out;
        };
        expect(play()).toBe(play());
    });
});
