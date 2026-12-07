// Shared by the tests: a game without a window (the hero has no eyes: they need a GPU texture) and a way to play a scripted input.
import { Group, createHumanoid } from "nova";
import { Game, NO_CONTROLS } from "../src/game";
import type { Controls } from "../src/game";

export const DT = 1 / 60;

export function makeGame(options: { seed?: number; enemies?: number } = {}): Game {
    const hero = createHumanoid({ eyes: false });
    return new Game({ hero, parent: new Group(), seed: options.seed ?? 1, enemies: options.enemies });
}

/** A script entry: from frame `at` (inclusive) the held controls are `hold`; `press` buttons are edges for exactly that frame. */
export interface Beat { at: number; hold?: Partial<Controls>; press?: Array<"light" | "heavy" | "dodge" | "lock"> }

export function play(game: Game, frames: number, beats: Beat[], each?: (frame: number) => void): void {
    let hold: Partial<Controls> = {};
    for (let f = 0; f < frames; f++) {
        for (const b of beats) {
            if (b.at === f && b.hold) hold = b.hold;
        }
        const c: Controls = { ...NO_CONTROLS, ...hold };
        for (const b of beats) if (b.at === f) for (const k of b.press ?? []) c[k] = true;
        game.step(DT, c);
        each?.(f);
    }
}

/** Controls that walk the hero toward a world point (the camera looks along the direction of travel, so "forward" is simply +1). */
export function toward(game: Game, x: number, z: number, run = true): Partial<Controls> {
    const dx = x - game.position[0], dz = z - game.position[1];
    return { moveZ: 1, moveX: 0, run, yaw: Math.atan2(dx, dz) };
}

/** A simple deterministic player: walks to the nearest living enemy and swings at it; heavy attacks when told. */
export function fighter(game: Game, frame: number, opts: { heavyEvery?: number } = {}): Controls {
    let best: { x: number; z: number } | null = null, bd = 1e9;
    for (const e of game.enemies) {
        if (e.state === "dead") continue;
        const d = Math.hypot(e.x - game.position[0], e.z - game.position[1]);
        if (d < bd) { bd = d; best = e; }
    }
    if (!best) return { ...NO_CONTROLS, yaw: game.yaw };
    const c: Controls = { ...NO_CONTROLS, ...toward(game, best.x, best.z) };
    if (bd < 2.6) { c.moveZ = 0; c.run = false; }
    const hv = opts.heavyEvery ?? 0;
    if (bd < 2.4 && frame % 22 === 0) c.light = true;
    if (hv > 0 && bd < 2.4 && frame % hv === 0) { c.light = false; c.heavy = true; }
    return c;
}
