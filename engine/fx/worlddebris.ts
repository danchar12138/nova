import { NovaError } from "../errors";
import { Physics, type Quat, type Vec3 } from "../physics";
import type { WorldMaps } from "./worldmaps";

/** A debris rock for offline settling. Radius and spawn position are in meters. */
export interface DebrisRock { radius: number; position: Vec3 }

/** Settled rock pose, with an awake flag to identify a bake that needs more steps. */
export interface SettledRock extends DebrisRock { rotation: Quat; awake: boolean }

/**
 * Drops sphere collision proxies onto the baked terrain in Jolt and returns their positions and rotations.
 * Use in an offline entry without an active Physics world. `steps` is the number of 1/60 s simulation steps.
 * @example
 * const poses = settleWorldDebris(maps, [{ radius: 0.65, position: [0, maps.sample("height", 0, 0) + 2, 0] }]);
 * writeFile(".nova/rocks.json", JSON.stringify(poses));
 */
export function settleWorldDebris(maps: WorldMaps, rocks: readonly DebrisRock[], steps = 360): SettledRock[] {
    const vertices: number[] = [], indices: number[] = [];
    const last = maps.resolution - 1;
    const stride = Math.max(1, Math.ceil(last / 256));
    const cells = Math.ceil(last / stride), n = cells + 1, half = maps.size / 2;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const row = Math.min(j*stride, last), col = Math.min(i*stride, last);
        vertices.push(col*maps.cellMeters-half, maps.at("height", col, row), row*maps.cellMeters-half);
        if (j < cells && i < cells) {
            const a = j*n+i;
            indices.push(a, a+n, a+1, a+1, a+n, a+n+1);
        }
    }
    const physics = new Physics({ autoStep: false });
    try {
        physics.addBody({ shape: "mesh", motion: "static", vertices, indices, friction: .9 });
        const bodies = rocks.map(({ radius, position }) => physics.addBody({ shape: "sphere", radius, position,
            friction: .9, restitution: .01, angularDamping: 1.8, linearDamping: .8 }));
        for (let i = 0; i < steps; i++) physics.step(1/60);
        return bodies.map((body, i) => {
            const state = body.state;
            if (!state.position || !state.rotation || state.active === undefined) {
                throw new NovaError("NV-ASSET-0001", `Debris body ${i} has no measured physics pose`);
            }
            return { radius: rocks[i]!.radius, position: state.position, rotation: state.rotation, awake: state.active };
        });
    } finally {
        physics.dispose();
    }
}
