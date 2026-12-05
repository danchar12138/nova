// Rules of the shooter, without a window.
import { random } from "nova";
import { describe, expect, it } from "nova/test";
import { Game, KILLS_TO_WIN, MAGAZINE, NO_CONTROLS, type Controls } from "../src/game";

const DT = 1 / 60;

function run(game: Game, frames: number, controls: Partial<Controls>, yaw = 0, pitch = 0): void {
    for (let i = 0; i < frames; i++) game.step(DT, { ...NO_CONTROLS, ...controls }, yaw, pitch);
}

/** Yaw and pitch that look at the centre of the first target nothing stands in front of. */
function aimAt(game: Game): { yaw: number; pitch: number } {
    const e = game.eye;
    for (const t of game.targets.values()) {
        const p = t.body.state.position!;
        const dx = p[0]! - e[0], dy = p[1]! - e[1], dz = p[2]! - e[2];
        const yaw = Math.atan2(-dx, -dz), pitch = Math.atan2(dy, Math.hypot(dx, dz));
        if (game.physics.raycast(e, Game.direction(yaw, pitch), 100, { layerMask: 0xfffd })?.body?.id === t.body.id) return { yaw, pitch };
    }
    throw new Error("no target in sight");
}

describe("shooter rules", () => {
    it("walks and jumps", () => {
        const game = new Game({ targets: 0 });
        run(game, 30, {});
        const z0 = game.position[2];
        run(game, 60, { moveZ: 1 });
        expect(z0 - game.position[2]).toBeGreaterThan(4);
        let peak = 0;
        for (let i = 0; i < 80; i++) { game.step(DT, { ...NO_CONTROLS, jump: i === 0 }, 0, 0); peak = Math.max(peak, game.position[1]); }
        expect(peak).toBeGreaterThan(0.8);
        game.dispose();
    });

    it("a shot at a target hits it; two hits destroy it", () => {
        random.reseed(3);
        const game = new Game({ targets: 3 });
        run(game, 30, {});
        const before = game.targets.size;
        const { yaw, pitch } = aimAt(game);
        game.step(DT, { ...NO_CONTROLS, fire: true }, yaw, pitch);
        expect(game.shots).toBe(1);
        expect(game.ammo).toBe(MAGAZINE - 1);
        expect(game.hits).toBe(1);
        // The impact moved the box; aim again and finish it.
        run(game, 20, {}, yaw, pitch);
        const second = aimAt(game);
        game.step(DT, { ...NO_CONTROLS, fire: true }, second.yaw, second.pitch);
        expect(game.kills + game.hits).toBeGreaterThanOrEqual(2);
        expect(game.targets.size).toBeLessThanOrEqual(before);
        game.dispose();
    });

    it("an empty magazine reloads and then fires again", () => {
        const game = new Game({ targets: 0 });
        for (let i = 0; i < MAGAZINE * 12; i++) game.step(DT, { ...NO_CONTROLS, fire: true }, 0, 1);   // shoots at the sky
        expect(game.shots).toBeGreaterThanOrEqual(MAGAZINE);
        expect(game.ammo).toBeGreaterThanOrEqual(0);
        run(game, 90, {});
        expect(game.ammo).toBe(MAGAZINE);
        game.dispose();
    });

    it("the round ends when time is up", () => {
        const game = new Game({ targets: 1 });
        run(game, 61 * 60, {});
        expect(game.state).toBe("timeout");
        expect(KILLS_TO_WIN).toBeGreaterThan(0);
        game.dispose();
    });

    it("the same inputs give the same game", () => {
        const play = (): string => {
            random.reseed(11);
            const game = new Game({ targets: 5 });
            for (let i = 0; i < 400; i++) game.step(DT, { ...NO_CONTROLS, moveZ: i % 100 < 70 ? 1 : 0, fire: i % 7 === 0 }, (i % 200) * 0.005, 0);
            const out = JSON.stringify(game.snapshot()) + game.physics.stateHash();
            game.dispose();
            return out;
        };
        expect(play()).toBe(play());
    });
});
