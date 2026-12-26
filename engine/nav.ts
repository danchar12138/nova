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
import { Mesh, Object3D } from "./scene";

/** World-space XYZ in metres and three indices per triangle. Accepts float32 vertex and uint32 index views or number arrays. */
export interface TriangleSoup {
    vertices: NonNullable<NavBuildDesc["vertices"]>;
    indices: NonNullable<NavBuildDesc["indices"]>;
}

/** Options of `NavMesh.build` (besides the geometry). */
export type NavOptions = Omit<NavBuildDesc, "vertices" | "indices">;

/**
 * Collects the triangles of every Mesh under `objects` in world space. Objects whose `userData.navigable === false` are skipped.
 *
 * @example
 * const soup = collectTriangles([ground, walls]);   // world space vertices and indices of every mesh below
 * const nav = NavMesh.build(soup);
 */
export function collectTriangles(objects: Object3D[]): { vertices: number[]; indices: number[] } {
    const vertices: number[] = [];
    const indices: number[] = [];
    const visit = (o: Object3D): void => {
        if (o.userData["navigable"] === false) return;
        const mesh = o as Mesh;
        if (mesh.isMesh) {
            o.updateMatrixWorld(true);
            const e = o.matrixWorld.elements;
            const position = mesh.geometry.attributes.position;
            if (position) {
                const base = vertices.length / 3;
                const a = position.array;
                const s = position.itemSize;
                for (let i = 0; i < position.count; i++) {
                    const x = a[i * s]!, y = a[i * s + 1]!, z = a[i * s + 2]!;
                    vertices.push(e[0]! * x + e[4]! * y + e[8]! * z + e[12]!, e[1]! * x + e[5]! * y + e[9]! * z + e[13]!, e[2]! * x + e[6]! * y + e[10]! * z + e[14]!);
                }
                const index = mesh.geometry.index;
                const count = mesh.geometry.indexCount;
                for (let i = 0; i < count; i++) indices.push(base + (index ? index.array[i]! : i));
            }
        }
        for (const child of o.children) visit(child);
    };
    for (const o of objects) visit(o);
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
    /** False when there is no connection or an end is off the mesh. */
    found: boolean;
    /** True when the path only leads to the closest reachable point to the target. */
    partial: boolean;
    /** Corner points from start to end. */
    points: Vec3[];
    /** Length along the path in metres. */
    length: number;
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
    static fromObjects(objects: Object3D[], options: NavOptions = {}): NavMesh {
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

    /** Find a route to walk on the baked mesh (寻路、绕开障碍物), with points, length and partial status. Each end is snapped to the mesh within `extents` (default 2 x 4 x 2 m). */
    findPath(start: Vec3, end: Vec3, extents: Vec3 = [2, 4, 2]): Path {
        const p = native.navFindPath(this.id, start, end, extents);
        const flat = p.points ?? [];
        const points: Vec3[] = [];
        for (let i = 0; i + 2 < flat.length; i += 3) points.push([flat[i]!, flat[i + 1]!, flat[i + 2]!]);
        return { found: p.found ?? false, partial: p.partial ?? false, points, length: p.length ?? 0 };
    }

    /** Snap to the nearest walkable point on the navigation mesh (吸附到最近的可行走地面). Return null if nothing lies within `extents` of `point`. */
    nearest(point: Vec3, extents: Vec3 = [2, 4, 2]): Vec3 | null {
        const r = native.navNearestPoint(this.id, point, extents);
        return r.found ? (r.point as Vec3) : null;
    }

    /** Walks a straight line on the mesh: `hit` is true when the line leaves the walkable area, `point` is where it stops. */
    raycast(start: Vec3, end: Vec3, extents: Vec3 = [2, 4, 2]): { hit: boolean; point: Vec3 } {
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
