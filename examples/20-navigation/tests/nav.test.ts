// Navigation checks: a path goes through the door, closing the door (partial re-bake) cuts it, an off-mesh link restores it, a
// crowd reaches its target, and two crowd runs end in the same state.
import { Crowd, NavMesh } from "nova";
import { describe, expect, it } from "nova/test";
import { level } from "../src/level";

const options = { agentRadius: 0.4, agentHeight: 1.8, cellSize: 0.25 };

describe("navigation", () => {
    it("bakes and finds a path through the door", () => {
        const nav = NavMesh.build(level(true), options);
        expect(nav.info.polygons).toBeGreaterThan(0);
        const p = nav.findPath([-10, 0, -10], [10, 0, 10]);
        expect(p.found).toBe(true);
        expect(p.partial).toBe(false);
        // The straight line is 28.3 m long; the way through the door is longer, but not by much.
        expect(p.length).toBeGreaterThan(28.4);
        expect(p.length).toBeLessThan(33);
        const throughDoor = p.points.some((q) => Math.abs(q[0]) < 1.3 && Math.abs(q[2]) < 1.3);
        expect(throughDoor).toBe(true);
        expect(nav.nearest([3, 2, 3])).not.toBe(null);
        expect(nav.raycast([-10, 0, -10], [-10, 0, 10]).hit).toBe(true);   // the wall is in the way
        expect(nav.raycast([-10, 0, -10], [-10, 0, -2]).hit).toBe(false);
        nav.dispose();
    });

    it("closing the door re-bakes only the tiles around it", () => {
        const nav = NavMesh.build(level(true), { ...options, tileSize: 32 });
        expect(nav.findPath([-10, 0, -10], [10, 0, 10]).found).toBe(true);
        const baked = nav.rebuild(level(false), [-1.5, -1, -1], [1.5, 3, 1]);
        expect(baked).toBeLessThan(16);   // not the whole level
        const closed = nav.findPath([-10, 0, -10], [10, 0, 10]);
        expect(closed.found && !closed.partial).toBe(false);
        nav.rebuild(level(true), [-1.5, -1, -1], [1.5, 3, 1]);
        expect(nav.findPath([-10, 0, -10], [10, 0, 10]).found).toBe(true);
        nav.dispose();
    });

    it("an off-mesh link crosses a closed wall", () => {
        const nav = NavMesh.build(level(false), { ...options, offMeshLinks: [10, 0, -1.5, 10, 0, 1.5, 0.5] });
        const p = nav.findPath([10, 0, -6], [10, 0, 6]);
        expect(p.found).toBe(true);
        expect(p.partial).toBe(false);
        nav.dispose();
    });

    it("a crowd walks through the door and repeats exactly", () => {
        const run = (): { hash: string; arrived: number } => {
            const nav = NavMesh.build(level(true), options);
            const crowd = new Crowd(nav, { maxAgents: 16 });
            const ids: number[] = [];
            for (let i = 0; i < 8; i++) ids.push(crowd.addAgent({ position: [-8 + (i % 4) * 1.2, 0, -8 + Math.floor(i / 4) * 1.2], maxSpeed: 4 }));
            for (const id of ids) crowd.setTarget(id, [8, 0, 8]);
            for (let i = 0; i < 60 * 14; i++) crowd.update(1 / 60);
            let arrived = 0;
            for (const id of ids) {
                const s = crowd.agent(id);
                const d = Math.hypot(s.position![0]! - 8, s.position![2]! - 8);
                if (d < 2) arrived++;
            }
            const hash = crowd.stateHash();
            crowd.dispose();
            nav.dispose();
            return { hash, arrived };
        };
        const a = run();
        const b = run();
        expect(a.arrived).toBe(8);
        expect(a.hash).toBe(b.hash);
    });
});
