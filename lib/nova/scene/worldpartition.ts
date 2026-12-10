// World partition (PLAN 12.11 P8): a grid of cells around the camera that are built and released as it moves, with the work spread over frames.
import { Group } from "./object3d";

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
    /** Cells that are wanted and not started. */
    queued: number;
    /** Cells released so far. */
    unloaded: number;
    /** Milliseconds the loaders used in the last frame. */
    loadMs: number;
}

interface CellState extends WorldCell {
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
    readonly options: Required<Omit<WorldPartitionOptions, "unload">> & Pick<WorldPartitionOptions, "unload">;
    readonly stats: WorldPartitionStats = { loaded: 0, loading: 0, queued: 0, unloaded: 0, loadMs: 0 };
    private readonly cells = new Map<string, CellState>();
    private readonly queue: CellState[] = [];
    private active: CellState | null = null;

    constructor(options: WorldPartitionOptions) {
        super();
        this.type = "WorldPartition";
        this.options = { unloadRadius: options.loadRadius + options.cellSize, budgetMs: 2, unload: options.unload, ...options } as WorldPartition["options"];
        if (!(this.options.cellSize > 0) || !(this.options.loadRadius > 0)) throw new Error("WorldPartition needs cellSize > 0 and loadRadius > 0");
    }

    private key(x: number, z: number): string { return `${x},${z}`; }

    /** True when cell (x, z) is built and in the scene. */
    isLoaded(x: number, z: number): boolean { return this.cells.get(this.key(x, z))?.ready ?? false; }

    /** Number of cells that exist (loaded or still being built). */
    get cellCount(): number { return this.cells.size; }

    /** Decides which cells are wanted around `position` (world coordinates), releases the far ones and advances the loaders within the frame budget. */
    update(position: { x: number; z: number }): void {
        const o = this.options, size = o.cellSize;
        const cx = Math.floor(position.x / size), cz = Math.floor(position.z / size);
        const range = Math.ceil(o.loadRadius / size) + 1;
        const wanted: CellState[] = [];
        for (let dz = -range; dz <= range; dz++) {
            for (let dx = -range; dx <= range; dx++) {
                const x = cx + dx, z = cz + dz;
                const centerX = (x + 0.5) * size, centerZ = (z + 0.5) * size;
                if (Math.hypot(centerX - position.x, centerZ - position.z) > o.loadRadius) continue;
                const k = this.key(x, z);
                let cell = this.cells.get(k);
                if (!cell) {
                    const group = new Group();
                    group.name = `cell ${x},${z}`;
                    cell = { x, z, centerX, centerZ, group, iterator: null, ready: false };
                    this.cells.set(k, cell);
                    wanted.push(cell);
                }
            }
        }
        // Nearest first.
        wanted.sort((a, b) => Math.hypot(a.centerX - position.x, a.centerZ - position.z) - Math.hypot(b.centerX - position.x, b.centerZ - position.z));
        this.queue.push(...wanted);
        this.queue.sort((a, b) => Math.hypot(a.centerX - position.x, a.centerZ - position.z) - Math.hypot(b.centerX - position.x, b.centerZ - position.z));
        // Unload.
        for (const [k, cell] of this.cells) {
            if (Math.hypot(cell.centerX - position.x, cell.centerZ - position.z) <= o.unloadRadius) continue;
            this.release(cell);
            this.cells.delete(k);
            const queued = this.queue.indexOf(cell);
            if (queued >= 0) this.queue.splice(queued, 1);
            if (this.active === cell) this.active = null;
        }
        // Build within the budget.
        const start = performance.now();
        let steps = 0;
        while (steps === 0 || performance.now() - start < o.budgetMs) {
            if (!this.active) {
                this.active = this.queue.shift() ?? null;
                if (!this.active) break;
                const result = o.load(this.active);
                this.active.iterator = result && typeof (result as Iterator<void>).next === "function" ? (result as Iterator<void>) : null;
                if (!this.active.iterator) { this.finish(this.active); this.active = null; steps++; continue; }
            }
            const step = this.active.iterator!.next();
            steps++;
            if (step.done) { this.finish(this.active); this.active = null; }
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
    }

    private release(cell: CellState): void {
        if (cell.ready) {
            this.options.unload?.(cell);
            this.remove(cell.group);
        } else {
            cell.iterator?.return?.();
        }
        this.stats.unloaded++;
    }
}
