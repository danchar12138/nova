import { Object3D, Physics, type RigidBody } from "nova";
import { expect, it } from "nova/test";

it("physics batch > hits, overlaps, contacts and explicit lookups resolve the same body on first use", () => {
    const world = new Physics({ autoStep: false, gravity: [0,0,0] });
    try {
        const options = { shape: "sphere" as const, radius: 0.3, motion: "static" as const, userData: 42 };
        const ids = world.addBodies(options, Float32Array.of(
            0,0,0, 0,0,0,1, 2,0,0, 0,0,0,1, 4,0,0, 0,0,0,1, 6,0,0, 0,0,0,1, 8,0,0, 0,0,0,1));
        options.userData = 0;
        const bodies: (RigidBody | undefined)[] = [];
        bodies[0] = world.raycast([0,2,0], [0,-1,0])!.body;
        bodies[1] = world.sweepPath([[2,2,0], [2,0,0]], 0.1)!.body;
        bodies[2] = world.overlapSphere([4,0,0], 0.1)[0];
        const moving = world.addBody({shape: "sphere", radius: 0.2, position: [6,0.4,0], contactEvents: true});
        world.onContact(e => { if (e.kind === "begin") bodies[3] = e.a === moving ? e.b : e.a; });
        world.step(1 / 60);
        bodies[4] = world.body(ids[4]!);
        for (const [i, id] of ids.entries()) {
            const b = bodies[i]!;
            expect(b).toBe(world.body(id));
            expect(b.id).toBe(id);
            expect(b.motion).toBe("static");
            expect(b.userData).toBe(42);
            expect(b.state.userData).toBe(b.userData);
        }
        expect(world.sweepSphere([2,1,0], [0,-1,0], 1, 0.1, {ignore: bodies[1]})).toBeNull();
        expect(() => world.body(ids[0]!, "dynamic")).toThrow("static");
        bodies[0]!.remove();
        expect(bodies[0]!.alive).toBe(false);
        expect(() => world.body(ids[0]!)).toThrow("NV-HANDLE-0001");
        expect(world.overlapSphere([0,0,0], 0.5)).toHaveLength(0);
    } finally { world.dispose(); }
});

it("physics batch > creation failure, bulk pose reads, linking one object and replacing the world", () => {
    const world = new Physics({autoStep: false, gravity: [0,0,0]});
    try {
        const transforms = Float32Array.of(1,2,3, 0,0,0,1, 4,5,6, 0,0,0,1);
        expect(() => world.addBodies({object: new Object3D()}, transforms)).toThrow("addBody");
        expect(() => world.addBodies({}, transforms.subarray(0, 10))).toThrow("7 float32");
        const ids = world.addBodies({motion: "kinematic", userData: 7}, transforms);
        const b = world.body(ids[0]!);
        expect(b.motion).toBe("kinematic");
        const object = new Object3D();
        b.object = object;
        b.moveTo([1,2,4], [0,0,0,1], 1/60);
        world.step(1/60);
        const seen: number[] = [];
        world.bulkRead(id => seen.push(id));
        expect(seen).toContain(b.id);
        world.sync();
        expect(object.position.z).toBeCloseTo(4);
        const other = new Physics({autoStep: false});
        try {
            expect(b.alive).toBe(false);
            expect(() => world.body(ids[0]!)).toThrow("NV-HANDLE-0001");
            expect(() => world.addBodies({}, transforms)).toThrow("NV-HANDLE-0001");
            expect(other.overlapSphere([1,2,3], 2)).toHaveLength(0);
        } finally { other.dispose(); }
    } finally { world.dispose(); }
});
