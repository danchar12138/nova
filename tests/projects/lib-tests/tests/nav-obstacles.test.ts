// NavMesh.addObstacle / removeObstacle: the mesh is carved around the obstacle, paths and crowd agents route around it, and removing it opens the way again.
import { Crowd, NavMesh } from "nova";
import type { TriangleSoup, Vec3 } from "nova";
import { describe, expect, it } from "nova/test";

function floor(): TriangleSoup {
    return { vertices: [-10, 0, -10, 10, 0, -10, 10, 0, 10, -10, 0, 10], indices: [0, 2, 1, 0, 3, 2] };
}
// The wall x = 0 from z = -10 to 4: the only way from the left to the right half is the gap at z > 4.
const wall = { shape: "box" as const, center: [0, 1, -3] as Vec3, halfExtents: [0.25, 1, 7] as Vec3 };

function crossingZ(points: Vec3[]): number {
    let z = -99;
    for (let i = 0; i + 1 < points.length; i++) {
        const a = points[i]!, b = points[i + 1]!;
        if ((a[0] <= 0 && b[0] >= 0) || (a[0] >= 0 && b[0] <= 0)) z = Math.max(z, a[2], b[2]);
    }
    return z;
}

describe("NavMesh obstacles", () => {
    it("accepts typed triangle views for both the first build and a tile rebuild", () => {
        const data = floor();
        const geometry = { vertices:Float32Array.from(data.vertices), indices:Uint32Array.from(data.indices) };
        const nav = NavMesh.build(geometry);
        try {
            expect(nav.rebuild(geometry,[-10,-1,-10],[10,1,10])).toBeGreaterThan(0);
            expect(nav.findPath([-5,0,0],[5,0,0]).found).toBe(true);
        } finally { nav.dispose(); }
    });
    it("carves the mesh, routes paths around the obstacle and opens again when it is removed", () => {
        const nav = NavMesh.build(floor(), { agentRadius: 0.4, agentHeight: 1.8 });
        const straight = nav.findPath([-5, 0, 0], [5, 0, 0]);
        expect(straight.points.length).toBeGreaterThan(1);
        expect(crossingZ(straight.points)).toBeLessThan(1);
        const id = nav.addObstacle(wall);
        const around = nav.findPath([-5, 0, 0], [5, 0, 0]);
        expect(crossingZ(around.points)).toBeGreaterThan(4);
        expect(nav.nearest([0, 0, -3], [0.1, 2, 0.1])).toBe(null);   // nothing walkable inside the wall
        nav.removeObstacle(id);
        expect(crossingZ(nav.findPath([-5, 0, 0], [5, 0, 0]).points)).toBeLessThan(1);
        nav.dispose();
    });

    it("lets crowd agents walk around a cylinder and a wall, deterministically", () => {
        const run = () => {
            const nav = NavMesh.build(floor(), { agentRadius: 0.4, agentHeight: 1.8 });
            nav.addObstacle(wall);
            nav.addObstacle({ shape: "cylinder", center: [-4, 1, 6], radius: 0.8, height: 2 });
            const crowd = new Crowd(nav, { maxAgents: 4 });
            const a = crowd.addAgent({ position: [-5, 0, 0], maxSpeed: 4, maxAcceleration: 30 });
            crowd.setTarget(a, [5, 0, 0]);
            let passedGap = false;
            for (let i = 0; i < 900; i++) {
                crowd.update(1 / 60);
                const p = crowd.agent(a).position;
                if (!p) throw new Error("crowd agent has no position");
                if (Math.abs(p[0]) < 0.4) passedGap = passedGap || p[2] > 4;
                expect(!(Math.abs(p[0]) < 0.2 && p[2] < 3.9)).toBe(true);   // never through the wall
            }
            const end = crowd.agent(a).position;
            if (!end) throw new Error("crowd agent has no final position");
            const hash = crowd.stateHash();
            crowd.dispose();
            nav.dispose();
            return { passedGap, end, hash };
        };
        const r1 = run(), r2 = run();
        expect(r1.passedGap).toBe(true);
        expect(r1.end[0]).toBeGreaterThan(4);
        expect(r1.hash).toBe(r2.hash);
    });
});
