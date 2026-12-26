// Crowd.setVelocity: an agent moves with a given velocity (knockback) and the navigation mesh keeps it on the floor.
import { Crowd, NavMesh } from "nova";
import type { TriangleSoup } from "nova";
import { describe, expect, it } from "nova/test";

function floor(): TriangleSoup {
    return { vertices: [-10, 0, -10, 10, 0, -10, 10, 0, 10, -10, 0, 10], indices: [0, 2, 1, 0, 3, 2] };
}

describe("Crowd.setVelocity", () => {
    it("moves the agent along the velocity and reports the velocity state", () => {
        const nav = NavMesh.build(floor(), { agentRadius: 0.4, agentHeight: 1.8 });
        const crowd = new Crowd(nav, { maxAgents: 4 });
        const a = crowd.addAgent({ position: [0, 0, 0], maxSpeed: 6, maxAcceleration: 40 });
        crowd.setVelocity(a, [3, 0, 0]);
        for (let i = 0; i < 60; i++) crowd.update(1 / 60);
        const s = crowd.agent(a);
        if (!s.position) throw new Error("crowd agent has no position");
        expect(s.position[0]).toBeGreaterThan(1.5);
        expect(Math.abs(s.position[2])).toBeLessThan(0.3);
        expect(s.target).toBe("velocity");
        crowd.stop(a);
        for (let i = 0; i < 60; i++) crowd.update(1 / 60);
        expect(crowd.agent(a).target).toBe("none");
        crowd.dispose();
        nav.dispose();
    });
});
