// Headless simulations for `nova sim` (PLAN section 12.9): a game that wants to be run many times reports its result with `sim.report`
// and ends the run with `sim.finish`; `nova sim <project> --runs=100 --speed=max` runs it with seeds 1..100 and prints statistics.
//
//   import { sim, random, onFixedUpdate } from "nova";
//   onFixedUpdate(() => {
//       world.step();
//       if (world.winner) { sim.report({ winner: world.winner, turns: world.turn }); sim.finish(); }
//   });
//
// Report numbers, strings or booleans (nested objects are flattened as `a.b`). Use `random` (seeded per run) for every random choice.

import { native } from "nova-native";
import { isDeterministic } from "./app";
import { simulating } from "./random";

/** Batch simulation interface: `report` the result of a run, `finish` it (only under `nova sim`), `active`, `seeded`.
 * @example sim.report({ iterations: 1 });
 */
export const sim = {
    /** The run's result so far. Call it as often as you like; the last call counts. */
    report(result: Record<string, unknown>): void {
        native.simReport(JSON.stringify(result));
    },
    /** Ends the run after the current frame. Does nothing unless the run was started by `nova sim`, so a game can call it unconditionally. */
    finish(): void {
        native.simFinish();
    },
    /** True when `nova sim` started this run (the game should skip drawing and sound). */
    get active(): boolean {
        return simulating;
    },
    /** True under `nova sim` and other seeded runs (replays, `seed=`). */
    get seeded(): boolean {
        return isDeterministic;
    },
};
