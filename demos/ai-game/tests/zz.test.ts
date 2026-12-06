import { describe, expect, it } from "nova/test";
import { botControls } from "../src/bot";
import { DT, Game } from "../src/game";
describe("dbg", () => { it("x", () => {
  const g = new Game({ seed: 21, spawns: false });
  const log: string[] = [];
  for (let i = 0; i < 600 * 60 && g.state === "playing"; i++) { g.step(DT, botControls(g, 1)); if (i % 1800 === 0) log.push(`${(i/60)|0}s pos ${g.x.toFixed(1)},${g.z.toFixed(1)} shards ${g.shardsCollected} goal ${JSON.stringify(g.objective())}`); }
  expect(log.join(" | ")).toBe("");
}); });
