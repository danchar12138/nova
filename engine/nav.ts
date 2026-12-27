// Navigation: navigation meshes baked from scene geometry, path queries and crowds of agents, on Recast / Detour.
//
//   const nav = NavMesh.fromObjects([ground, walls], { agentRadius: 0.4, agentHeight: 1.8 });
//   const path = nav.findPath([0, 0, 0], [20, 0, 15]);          // { found, points: [[x, y, z], ...], length }
//   const crowd = new Crowd(nav, { maxAgents: 64 });
//   const id = crowd.addAgent({ position: [1, 0, 1] });
//   crowd.setTarget(id, [20, 0, 15]);
//   onFixedUpdate((dt) => crowd.update(dt));                  // then read crowd.agent(id).position
//
// Geometry is in world space, metres, +Y up, counter-clockwise triangles seen from above (the usual front face). A navmesh is
// stored as tiles; after geometry changed (a door closed, a bridge fell) `rebuild` bakes only the tiles that changed.

import { native } from "nova-native";
import type { CrowdAgentDesc, CrowdAgentState, NavBuildDesc, NavBuildResult } from "nova-native";
import type { Vec3 } from "./physics";
import { InstancedMesh, Mesh, type BufferGeometry, Object3D } from "./scene";
import type { Matrix4 } from "./math";
import { NovaError } from "./errors";

/** World-space XYZ in metres and three indices per triangle. Accepts float32 vertex and uint32 index views or number arrays. */
export interface TriangleSoup {
    vertices: NonNullable<NavBuildDesc["vertices"]>;
    indices: NonNullable<NavBuildDesc["indices"]>;
}

/** Options of `NavMesh.build` (besides the geometry). */
export type NavOptions = Omit<NavBuildDesc, "vertices" | "indices">;

/** One contribution to a navigation bake. The world matrix is detached. Geometry is shared until replaced. */
export interface NavSource {
    geometry: BufferGeometry;
    world: Matrix4;
}

/** Enumerate active mesh instances with current ancestor transforms, skipping non-navigable subtrees.
 * Edit or filter the results before {@link collectTriangles}. Instance slots refer to this traversal only.
 * @effect 独立筛选或替换参与寻路计算的实例几何。Filter or replace individual mesh instances before building walkable surfaces.
 */
export function* navigationSources(objects: Iterable<Object3D>): Generator<NavSource & { mesh: Mesh; instance?: number }> {
    function* visit(object: Object3D, root: boolean): ReturnType<typeof navigationSources> {
        if (object.userData["navigable"] === false) return;
        object.updateWorldMatrix(root, false);
        if (object instanceof InstancedMesh) {
            for (let instance = 0; instance < object.count; instance++) {
                const world = object.getMatrixAt(instance).premultiply(object.matrixWorld);
                yield { mesh: object, instance, world, geometry: object.geometry };
            }
        } else if (object instanceof Mesh) {
            yield { mesh: object, world: object.matrixWorld.clone(), geometry: object.geometry };
        }
        for (const child of object.children) yield* visit(child, false);
    }
    for (const root of objects) yield* visit(root, true);
}

/** Collect world-space triangles from scene roots or edited {@link navigationSources}. Reflections preserve
 * the original front side. Use the same soup for {@link NavMesh.build} or {@link NavMesh.rebuild}.
 * @example const soup = collectTriangles([...navigationSources(roots)].filter(s => s.mesh !== excluded));
 */
export function collectTriangles(objects: Iterable<Object3D | NavSource>): { vertices: number[]; indices: number[] } {
    const vertices: number[] = [], indices: number[] = [];
    function append({geometry, world}: NavSource): void {
        const p = geometry.attributes.position, index = geometry.index;
        if (!p && !geometry.indexCount) return;
        if (!p || p.itemSize !== 3 || geometry.indexCount % 3 || (index && index.itemSize !== 1))
            throw new NovaError("NV-NAV-0001", "expected XYZ positions and triangle triples per navigation source");
        const base = vertices.length / 3, e = world.elements;
        for (let i = 0; i < p.count; i++) {
            const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
            const wx = e[0]*x + e[4]*y + e[8]*z + e[12], wy = e[1]*x + e[5]*y + e[9]*z + e[13], wz = e[2]*x + e[6]*y + e[10]*z + e[14];
            if (!Number.isFinite(Math.fround(wx)) || !Number.isFinite(Math.fround(wy)) || !Number.isFinite(Math.fround(wz)))
                throw new NovaError("NV-NAV-0001", `navigation source vertex ${i} exceeds finite float32 world coordinates`);
            vertices.push(wx,wy,wz);
        }
        const mirrored = world.determinant() < 0;
        function at(i: number): number {
            const vertex = index ? index.array[i] : i;
            if (!Number.isInteger(vertex) || vertex < 0 || vertex >= p.count)
                throw new NovaError("NV-NAV-0001", `navigation source index ${i} refers to missing vertex ${vertex}`);
            return base + vertex;
        }
        for (let i = 0; i < geometry.indexCount; i += 3)
            indices.push(at(i), at(i + (mirrored ? 2 : 1)), at(i + (mirrored ? 1 : 2)));
    }
    for (const item of objects) {
        if (item instanceof Object3D) for (const source of navigationSources([item])) append(source);
        else append(item);
    }
    return { vertices, indices };
}

/**
 * A dynamic obstacle of a navigation mesh: a box (half extents, optional yaw) or a vertical cylinder; `center` is the middle of the shape in metres.
 *
 * @example
 * const box: NavObstacle = { shape: "box", center: [0, 1, 0], halfExtents: [1, 1, 1], yaw: 0.5 };
 * const post: NavObstacle = { shape: "cylinder", center: [2, 1, 0], radius: 0.3, height: 2 };
 */
export type NavObstacle =
    | { shape: "box"; center: Vec3; halfExtents: Vec3; yaw?: number }
    | { shape: "cylinder"; center: Vec3; radius: number; height: number };

/** Result of `NavMesh.findPath`. */
export interface Path {
    /** True for both complete and partial routes. False when snapping or routing failed. */
    found: boolean;
    /** True when the path only leads to the closest reachable point to the target. */
    partial: boolean;
    /** Corner points from start to end. */
    points: Vec3[];
    /** Length along the path in metres. */
    length: number;
}

/** Displacement in the initial root frame (metres, +Z forward) and accumulated yaw (radians, +Z toward +X). */
export interface TrajectorySample { x: number; z: number; yaw: number }

/** Sample a world polyline at nondecreasing travel distances in metres, from points[0] with the supplied
 * initial yaw in radians. Measures 3D length like {@link Physics.sweepPath}, returns local horizontal motion.
 * Holds at the end. Turns follow the shortest angle between successive headings, including skipped corners.
 * At a corner use the incoming heading. Zero travel and vertical segments preserve the previous heading.
 * @example const trajectory = pathTrajectory(route.points, yaw, db.horizon.map(t => distanceAt(t)));
 * const match = matcher.search({ speed, trajectory });
 */
export function pathTrajectory(points: readonly Vec3[], yaw: number, distances: readonly number[]): TrajectorySample[] {
    if (!points.length || !Number.isFinite(yaw)) throw new RangeError("path trajectory needs an origin and finite yaw");
    for (const p of points) {
        if (p.length !== 3 || !p.every(Number.isFinite) || !Number.isFinite(Math.fround(p[0])) ||
            !Number.isFinite(Math.fround(p[1])) || !Number.isFinite(Math.fround(p[2])))
            throw new RangeError("expected finite path XYZ triples within float32 range");
    }
    const origin = points[0]!, c = Math.cos(yaw), s = Math.sin(yaw);
    let end = 0, length = 0, dx = 0, dz = 0, heading = yaw, angle = 0, segment = 0;
    const result: TrajectorySample[] = [];
    for (const d of distances) {
        if (!Number.isFinite(d) || d < (distances[result.length - 1] ?? 0))
            throw new RangeError("path distances must be finite, nonnegative and nondecreasing");
        while (end < d && segment + 1 < points.length) {
            const a = points[segment]!, b = points[++segment]!;
            dx = b[0] - a[0]; dz = b[2] - a[2];
            length = Math.hypot(dx, b[1] - a[1], dz);
            end += length;
            if (dx || dz) {
                const next = Math.atan2(dx, dz), delta = next - heading;
                angle += Math.atan2(Math.sin(delta), Math.cos(delta));
                heading = next;
            }
        }
        const back = length ? Math.max(0, (end - d) / length) : 0;
        const x = points[segment]![0] - origin[0] - dx * back;
        const z = points[segment]![2] - origin[2] - dz * back;
        result.push({ x: c * x - s * z, z: s * x + c * z, yaw: angle });
    }
    return result;
}

// Detour filters candidate polygon bounds. The closest point on a diagonal can still be outside the box.
function within(point: Vec3, snap: Vec3, extents: Vec3): boolean {
    return snap.every((x,i) => Math.abs(x - Math.fround(point[i])) <= Math.fround(extents[i]));
}

/** A baked navigation mesh (导航网格) of walkable surfaces. Use {@link NavMesh.findPath} for routes. */
export class NavMesh {
    /** Handle of the native mesh. */
    readonly id: number;
    /** Tiles with walkable area, polygons, and the time the bake took. */
    readonly info: NavBuildResult;
    private disposed = false;

    private constructor(info: NavBuildResult) {
        this.info = info;
        this.id = info.id ?? 0;
    }

    /** Bakes a mesh from triangles. Throws NV-NAV-0001 when no walkable area is found. */
    static build(geometry: TriangleSoup, options: NavOptions = {}): NavMesh {
        return new NavMesh(native.navBuild({ ...options, vertices: geometry.vertices, indices: geometry.indices }));
    }

    /** Bakes a mesh from the meshes under `objects` (see `collectTriangles`). */
    static fromObjects(objects: Iterable<Object3D | NavSource>, options: NavOptions = {}): NavMesh {
        return NavMesh.build(collectTriangles(objects), options);
    }

    /**
     * Replaces the geometry and re-bakes the tiles that overlap the box (`min`, `max` corners in metres).
     * @returns the number of tiles baked.
     */
    rebuild(geometry: TriangleSoup, min: Vec3, max: Vec3): number {
        return native.navRebuild(this.id, geometry.vertices, geometry.indices, min, max);
    }

    /**
     * Carve a temporary or persistent obstacle for route planning (动态障碍、临时封路、绕行). Affected tiles rebake immediately with agent clearance. Paths and `Crowd` agents avoid it from the next frame.
     * A box is axis aligned unless `yaw` (radians around y) is set; `center` is the middle of the shape. Obstacles keep their ids until removed and are part of the deterministic bake.
     * @returns the obstacle id for {@link NavMesh.removeObstacle}.
     *
     * @example
     * const nav = NavMesh.build(floor);
     * const wall = nav.addObstacle({ shape: "box", center: [0, 1, 0], halfExtents: [0.25, 1, 4] });
     * const crate = nav.addObstacle({ shape: "cylinder", center: [3, 0.5, 2], radius: 0.6, height: 1 });
     * nav.removeObstacle(wall);   // the door opens
     */
    addObstacle(obstacle: NavObstacle): number {
        const yaw = obstacle.shape === "box" ? obstacle.yaw ?? 0 : 0;
        const size: Vec3 = obstacle.shape === "box" ? obstacle.halfExtents : [obstacle.radius, obstacle.height / 2, 0];
        return native.navAddObstacle(this.id, obstacle.shape === "box" ? 0 : 1, obstacle.center, size, yaw);
    }

    /** Reopen a blocked area (移除障碍物) by id from {@link NavMesh.addObstacle} and rebake its tiles. */
    removeObstacle(id: number): void {
        native.navRemoveObstacle(this.id, id);
    }

    /** Find a route to walk on the baked mesh (寻路、绕开障碍物), with points, length and partial status. Each end is snapped to the mesh within `extents` (default 2 x 4 x 2 m).
     * @effect 从起点到目的地规划绕开挡路区域的可行路线，不驱动角色移动。Find a walkable detour around obstacles to a destination.
     */
    findPath(start: Vec3, end: Vec3, extents: Vec3 = [2, 4, 2]): Path {
        const p = native.navFindPath(this.id, start, end, extents);
        const flat = p.points ?? [];
        const points: Vec3[] = [];
        for (let i = 0; i + 2 < flat.length; i += 3) points.push([flat[i]!, flat[i + 1]!, flat[i + 2]!]);
        // A partial route ends at a reachable boundary, so only a separate query can verify the target snap.
        if (!p.found || !points.length || !within(start,points[0],extents) ||
            (p.partial ? !this.nearest(end,extents) : !within(end,points[points.length-1],extents)))
            return { found: false, partial: false, points: [], length: 0 };
        return { found: true, partial: p.partial ?? false, points, length: p.length ?? 0 };
    }

    /** Snap to the nearest walkable point on the navigation mesh (吸附到最近的可行走地面). Return null if nothing lies within `extents` of `point`. */
    nearest(point: Vec3, extents: Vec3 = [2, 4, 2]): Vec3 | null {
        const r = native.navNearestPoint(this.id, point, extents);
        return r.found && r.point && within(point,r.point,extents) ? r.point : null;
    }

    /** Walks a straight line on the mesh. `hit` is true when the line leaves the walkable area, `point` is where it stops.
     * Uses one nearest-point query to reject an off-mesh start with NV-NAV-0001 before testing the line. */
    raycast(start: Vec3, end: Vec3, extents: Vec3 = [2, 4, 2]): { hit: boolean; point: Vec3 } {
        if (!this.nearest(start,extents)) throw new NovaError("NV-NAV-0001", "no walkable ray start within extents");
        const r = native.navRaycast(this.id, start, end, extents);
        return { hit: r.hit ?? false, point: (r.point ?? end) as Vec3 };
    }

    /** A random point on the mesh. Pass the game's seeded generator (`random.next`) so that runs repeat. */
    randomPoint(next: () => number): Vec3 | null {
        const r = native.navRandomPoint(this.id, next(), next(), next());
        return r.found ? (r.point as Vec3) : null;
    }

    /** Polygon outlines as lines (see `Physics.debugLines` for the format). */
    debugLines(): { positions: Float32Array; colors: Uint32Array } {
        const d = native.navDebugLines(this.id);
        return { positions: Float32Array.from(d.positions ?? []), colors: Uint32Array.from(d.colors ?? []) };
    }

    /** Destroys the mesh and its crowds. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        native.navDestroy(this.id);
    }
}

/** Options of the `Crowd` constructor. */
export interface CrowdOptions {
    /** Capacity (default 128, at most 4096). */
    maxAgents?: number;
    /** Largest agent radius in metres (default 0.6). */
    maxAgentRadius?: number;
}

/** What `Crowd.agent` returns. */
export type AgentState = CrowdAgentState;

/** Agents that walk over a navigation mesh with local avoidance (DetourCrowd). */
export class Crowd {
    readonly id: number;
    private readonly records = new Uint8Array(32 * 256);
    private buffer = this.records;

    constructor(readonly navMesh: NavMesh, options: CrowdOptions = {}) {
        this.id = native.navCrowdCreate(navMesh.id, options.maxAgents ?? 128, options.maxAgentRadius ?? 0.6);
    }

    /** Adds an agent (position in metres, speed in m/s) and returns its index. */
    addAgent(desc: CrowdAgentDesc = {}): number {
        return native.navCrowdAddAgent(this.id, desc);
    }

    removeAgent(agent: number): void {
        native.navCrowdRemoveAgent(this.id, agent);
    }

    /** Sends an agent to a point (snapped to the mesh within 2 m). */
    setTarget(agent: number, target: Vec3): void {
        native.navCrowdSetTarget(this.id, agent, target);
    }

    /**
     * Moves an agent with a velocity (m/s) until the next `setTarget` or `stop`: knockback, pushes, scripted dashes.
     * Call it every step to ramp the velocity down. Avoidance still applies and the agent stays on the navigation mesh.
     *
     * @example
     * crowd.setVelocity(enemy, [dir.x * 6, 0, dir.z * 6]);   // shove the enemy away
     */
    setVelocity(agent: number, velocity: Vec3): void {
        native.navCrowdSetVelocity(this.id, agent, velocity);
    }

    /** Stops an agent where it is. */
    stop(agent: number): void {
        native.navCrowdStop(this.id, agent);
    }

    /** Advances all agents by `dt` seconds (call once per fixed step). */
    update(dt: number): void {
        native.navCrowdUpdate(this.id, dt);
    }

    /** Position, velocity and movement state (`target` is none, moving, waiting, arrived, failed or velocity). */
    agent(agent: number): AgentState {
        return native.navCrowdAgent(this.id, agent);
    }

    /** Calls `callback(index, x, y, z, vx, vy, vz, moving)` for every active agent. */
    forEachAgent(callback: (index: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, moving: boolean) => void): number {
        let count = native.navCrowdReadAgents(this.id, this.buffer);
        if (count * 32 > this.buffer.byteLength) {
            this.buffer = new Uint8Array(count * 64);
            count = native.navCrowdReadAgents(this.id, this.buffer);
        }
        const u32 = new Uint32Array(this.buffer.buffer, 0, count * 8);
        const f32 = new Float32Array(this.buffer.buffer, 0, count * 8);
        for (let i = 0; i < count; i++) {
            const o = i * 8;
            callback(u32[o]!, f32[o + 1]!, f32[o + 2]!, f32[o + 3]!, f32[o + 4]!, f32[o + 5]!, f32[o + 6]!, (u32[o + 7]! & 2) !== 0);
        }
        return count;
    }

    /** Hash of all agent positions and velocities, for determinism checks. */
    stateHash(): string {
        return native.navCrowdHash(this.id);
    }

    dispose(): void {
        native.navCrowdDestroy(this.id);
    }
}
