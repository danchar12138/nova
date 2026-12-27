// World partition: a grid of cells around the camera that are built and released as it moves, with the work spread over frames.
import { Group, type Object3D } from "./object3d";

// Keep display eligibility independent of authored visibility and of resource ownership.
class ResidentGroup extends Group {
    coverage = 0;
    override traverseVisible(callback: (object: Object3D) => void): void {
        if (this.coverage > 0) super.traverseVisible(callback);
    }
}

/** One cell of a {@link WorldPartition}. */
export interface WorldCell {
    /** Cell column and row (cell (x, z) covers [x, x + 1) * cellSize on the X and Z axes). */
    readonly x: number;
    readonly z: number;
    /** World position of the cell's centre on the XZ plane. */
    readonly centerX: number;
    readonly centerZ: number;
    /** Everything the loader adds for this cell goes into this group; removing the cell releases it. */
    readonly group: Group;
}

/** Builds a cell: either a plain function or a generator function (`function*`) that yields wherever the work can be split between frames. */
export type CellLoader = (cell: WorldCell) => void | Iterator<void>;

/** Options of a {@link WorldPartition}: cell size, load and unload radii in m, the per-frame time budget and the cell loader. */
export interface WorldPartitionOptions {
    /** Edge length of a cell in meters. */
    cellSize: number;
    /** Cells whose centre is closer than this to the camera (XZ distance, meters) are loaded. */
    loadRadius: number;
    /** Loaded cells farther than this are unloaded (default: loadRadius + one cell, so a cell at the border does not flicker). */
    unloadRadius?: number;
    /** Milliseconds per frame the loaders may use (default 2). At least one step of one loader always runs per frame, so a long step is a hitch. */
    budgetMs?: number;
    /** Width in metres inside loadRadius for smooth distance coverage (default zero). The project
     * applies the weight to its draws, including shadow or reflection passes. This does not blend materials. */
    fadeWidth?: number;
    /** Smooth the weight after each loader completes, including late arrivals (default zero).
     * When enabled, pass simulation delta seconds on every update. No wall clock is sampled. */
    fadeInSeconds?: number;
    /** Called when ready coverage changes (also on forced eviction to zero). For example, scale
     * light intensity from an authored value or select stable instances. Scene traversal excludes
     * zero-weight cells automatically. Nonzero coverage never changes user materials or visibility. */
    onCoverage?: (cell: WorldCell, weight: number) => void;
    /** Builds a cell. Add objects to `cell.group`. */
    load: CellLoader;
    /** Called before a cell's group is removed from the world (release GPU resources that are not shared). */
    unload?: (cell: WorldCell) => void;
}

/** Counters of the partition. */
export interface WorldPartitionStats {
    /** Cells that are fully built and in the scene. */
    loaded: number;
    /** Cells whose loader has not finished. */
    loading: number;
    /** Waiting cells, including paused speculative loads. */
    queued: number;
    /** Cells released so far. */
    unloaded: number;
    /** Milliseconds the loaders used in the last frame. */
    loadMs: number;
}

interface CellState extends WorldCell {
    readonly group: ResidentGroup;
    distance: number;
    residentDistance: number;
    age: number;
    iterator: Iterator<void> | null;
    ready: boolean;
}

/**
 * A grid of cells around the camera. Call `update(camera.position)` every frame: the cells within `loadRadius` are built (nearest first, within
 * `budgetMs` per frame) and added to this group; the ones beyond `unloadRadius` are removed. Add the partition to the scene like any group.
 *
 * @example
 * const world = new WorldPartition({
 *   cellSize: 60, loadRadius: 240,
 *   *load(cell) { for (let i = 0; i < 10; i++) { cell.group.add(makeProp(cell, i)); yield; } },
 * });
 * scene.add(world);
 * onFrame(() => world.update(camera.position));
 */
export class WorldPartition extends Group {
    readonly options: Required<Omit<WorldPartitionOptions, "unload" | "onCoverage">> & Pick<WorldPartitionOptions, "unload" | "onCoverage">;
    readonly stats: WorldPartitionStats = { loaded: 0, loading: 0, queued: 0, unloaded: 0, loadMs: 0 };
    private readonly cells = new Map<string, CellState>();
    private readonly queue: CellState[] = [];
    private active: CellState | null = null;

    constructor(options: WorldPartitionOptions) {
        super();
        this.type = "WorldPartition";
        this.options = { fadeWidth: 0, fadeInSeconds: 0, unloadRadius: options.loadRadius + options.cellSize, budgetMs: 2, unload: options.unload, ...options } as WorldPartition["options"];
        const {cellSize,loadRadius,unloadRadius,budgetMs,fadeWidth,fadeInSeconds} = this.options;
        if (![cellSize,loadRadius,unloadRadius,budgetMs,fadeWidth,fadeInSeconds].every(Number.isFinite) || cellSize <= 0 || loadRadius <= 0 ||
            unloadRadius < loadRadius || budgetMs < 0 || fadeWidth < 0 || fadeWidth > loadRadius || fadeInSeconds < 0)
            throw new Error("WorldPartition needs finite positive cellSize, 0 < loadRadius <= unloadRadius, 0 <= fadeWidth <= loadRadius and nonnegative budgetMs and fadeInSeconds");
    }

    private key(x: number, z: number): string { return `${x},${z}`; }

    /** True when cell (x, z) is built and in the scene. */
    isLoaded(x: number, z: number): boolean { return this.cells.get(this.key(x, z))?.ready ?? false; }

    /** Number of cells that exist (loaded or still being built). */
    get cellCount(): number { return this.cells.size; }

    private weight(cell: CellState, distance: number): number {
        const {loadRadius,fadeWidth,fadeInSeconds} = this.options;
        const t = fadeWidth ? Math.max(0, Math.min(1,(loadRadius-distance)/fadeWidth)) : Number(distance <= loadRadius);
        const a = fadeInSeconds ? Math.min(1,cell.age/fadeInSeconds) : 1;
        return t*t*(3-2*t) * a*a*(3-2*a);
    }

    private publish(cell: CellState, value: number, initial = false): void {
        if (!initial && cell.group.coverage === value) return;
        cell.group.coverage = value;
        this.options.onCoverage?.(cell, value);
    }

    /** Visit ready cells once with nearest-view distance and smooth coverage. Cache in project batches for
     * custom rendering (Slang nova.footprint keepCoverage on stable IDs). Zero coverage can remain resident until unloadRadius.
     * Pass a specific view to evaluate each camera independently without advancing the loader. */
    forEachReady(visit: (cell: WorldCell, weight: number, distance: number) => void, view?: {x:number; z:number}): void {
        if (view && (!Number.isFinite(view.x) || !Number.isFinite(view.z))) throw new Error("WorldPartition needs a finite view");
        for (const cell of this.cells.values()) if (cell.ready) {
            const distance = view ? Math.hypot(cell.centerX-view.x,cell.centerZ-view.z) : cell.distance;
            visit(cell, view ? this.weight(cell,distance) : cell.group.coverage, distance);
        }
    }

    /** Advance the shared residency budget once for all views. Centers within any load radius are queued,
     * cells outside every unload radius are released. Pass [] to cancel queued loads and release all cells.
     * Optional prefetch extends residency only. It never changes visible weights or takes priority over a nearer view. */
    update(position: { x: number; z: number } | readonly { x: number; z: number }[], deltaSeconds?: number,
           prefetch?: {x:number; z:number}): void {
        const o = this.options, size = o.cellSize;
        const views: readonly {x:number;z:number}[] = Array.isArray(position) ? position : [position as {x:number;z:number}];
        const dt = deltaSeconds ?? (o.fadeInSeconds ? NaN : 0);
        if (!Number.isFinite(dt) || dt < 0) throw new Error("WorldPartition needs nonnegative deltaSeconds for fadeInSeconds");
        const requests = prefetch && views.length ? [...views, prefetch] : views;
        const range = Math.ceil(o.loadRadius / size) + 1;
        if (!Number.isSafeInteger(range) || requests.some(p => !Number.isSafeInteger(Math.floor(p.x/size)) || !Number.isSafeInteger(Math.floor(p.z/size))))
            throw new Error("WorldPartition needs finite views and safe cell coordinates");
        for (const view of requests) {
            const cx = Math.floor(view.x / size), cz = Math.floor(view.z / size);
            for (let dz = -range; dz <= range; dz++) for (let dx = -range; dx <= range; dx++) {
                const x = cx + dx, z = cz + dz;
                const centerX = (x + 0.5) * size, centerZ = (z + 0.5) * size;
                const distance = Math.hypot(centerX - view.x, centerZ - view.z);
                if (distance > o.loadRadius) continue;
                const k = this.key(x, z);
                if (this.cells.has(k)) continue;
                const group = new ResidentGroup();
                group.name = `cell ${x},${z}`;
                const cell = { x, z, centerX, centerZ, distance, residentDistance: distance, age: 0, group, iterator: null, ready: false };
                this.cells.set(k,cell);
                this.queue.push(cell);
            }
        }
        for (const [k,cell] of this.cells) {
            cell.distance = Infinity;
            for (const view of views) cell.distance = Math.min(cell.distance,Math.hypot(cell.centerX-view.x,cell.centerZ-view.z));
            cell.residentDistance = prefetch && views.length ? Math.min(cell.distance,Math.hypot(cell.centerX-prefetch.x,cell.centerZ-prefetch.z)) : cell.distance;
            if (cell.ready) cell.age += dt;
            if (cell.residentDistance <= o.unloadRadius) {
                if (cell.ready) this.publish(cell, this.weight(cell, cell.distance));
                continue;
            }
            this.release(cell);
            this.cells.delete(k);
            if (this.active === cell) this.active = null;
        }
        let keep = 0;
        for (const cell of this.queue) if (cell.residentDistance <= o.unloadRadius) this.queue[keep++] = cell;
        this.queue.length = keep;
        // Pause speculative iterators when actual views need the budget. Resume without rebuilding.
        if (this.active && this.active.distance > o.loadRadius && this.queue.some(c => c.distance <= o.loadRadius)) {
            this.queue.push(this.active);
            this.active = null;
        }
        this.queue.sort((a,b) => Number(a.distance > o.loadRadius) - Number(b.distance > o.loadRadius) ||
            (a.distance <= o.loadRadius ? a.distance-b.distance : a.residentDistance-b.residentDistance));
        // Build within the budget.
        const start = performance.now();
        let steps = 0;
        while (steps === 0 || performance.now() - start < o.budgetMs) {
            const cell: CellState | undefined = this.active ?? this.queue.shift();
            if (!cell) break;
            this.active = cell;
            steps++;
            try {
                if (!cell.iterator) {
                    const result = o.load(cell);
                    if (result && typeof result.next === "function") cell.iterator = result;
                }
                if (cell.iterator && !cell.iterator.next().done) continue;
            } catch (error) {
                // A thrown generator is closed. Never publish its partially built group on the next update.
                this.active = null;
                this.cells.delete(this.key(cell.x,cell.z));
                throw error;
            }
            this.active = null;
            this.finish(cell);
        }
        this.stats.loadMs = performance.now() - start;
        this.stats.queued = this.queue.length;
        this.stats.loading = this.active ? 1 : 0;
        this.stats.loaded = this.children.length;
    }

    private finish(cell: CellState): void {
        cell.ready = true;
        cell.iterator = null;
        this.add(cell.group);
        this.publish(cell, this.weight(cell,cell.distance), true);
    }

    private release(cell: CellState): void {
        if (cell.ready) {
            this.publish(cell,0);
            this.options.unload?.(cell);
            this.remove(cell.group);
        } else {
            cell.iterator?.return?.();
        }
        this.stats.unloaded++;
    }
}
