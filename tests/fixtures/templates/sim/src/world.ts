// A foraging colony on a grid: ants leave the nest, find food piles, carry the food home and lay a scent trail that other ants follow.
// There is no rendering in this file and every random choice comes from `random` (seeded per run), so the same seed gives the same
// colony: tests, replays and `nova sim` all run exactly this code.
import { random } from "nova";

export const SIZE = 48;

export interface WorldOptions {
    ants?: number;
    piles?: number;
    foodPerPile?: number;
    /** Chance (0..1) that a searching ant follows the strongest scent next to it instead of wandering. */
    follow?: number;
    /** Fraction of the scent that is left after a step (0..1). */
    persistence?: number;
    /** The run ends after this many steps even if food is left. */
    maxSteps?: number;
}

export interface Ant {
    x: number;
    y: number;
    carrying: boolean;
}

const NEIGHBOURS: ReadonlyArray<readonly [number, number]> = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

export class World {
    readonly options: Required<WorldOptions>;
    readonly nest = { x: SIZE >> 1, y: SIZE >> 1 };
    readonly ants: Ant[] = [];
    readonly food = new Int32Array(SIZE * SIZE);
    readonly scent = new Float32Array(SIZE * SIZE);
    readonly totalFood: number;
    delivered = 0;
    steps = 0;
    /** Step at which half of the food was home (0 until it happens). */
    halfwayStep = 0;

    constructor(options: WorldOptions = {}) {
        this.options = { ants: 40, piles: 5, foodPerPile: 30, follow: 0.8, persistence: 0.97, maxSteps: 3000, ...options };
        for (let i = 0; i < this.options.ants; i++) this.ants.push({ x: this.nest.x, y: this.nest.y, carrying: false });
        let total = 0;
        for (let i = 0; i < this.options.piles; i++) {
            // Piles are at least 10 cells from the nest.
            for (let tries = 0; tries < 100; tries++) {
                const x = random.int(2, SIZE - 3), y = random.int(2, SIZE - 3);
                if (Math.hypot(x - this.nest.x, y - this.nest.y) < 10) continue;
                this.food[y * SIZE + x] += this.options.foodPerPile;
                total += this.options.foodPerPile;
                break;
            }
        }
        this.totalFood = total;
    }

    get finished(): boolean {
        return this.delivered >= this.totalFood || this.steps >= this.options.maxSteps;
    }

    private inside(x: number, y: number): boolean {
        return x >= 0 && y >= 0 && x < SIZE && y < SIZE;
    }

    step(): void {
        if (this.finished) return;
        this.steps++;
        const { follow, persistence } = this.options;
        for (const ant of this.ants) {
            const here = ant.y * SIZE + ant.x;
            if (ant.carrying) {
                // Walk home in a straight line, leaving scent behind.
                this.scent[here] = Math.min(10, this.scent[here]! + 1);
                ant.x += Math.sign(this.nest.x - ant.x);
                ant.y += Math.sign(this.nest.y - ant.y);
                if (ant.x === this.nest.x && ant.y === this.nest.y) {
                    ant.carrying = false;
                    this.delivered++;
                    if (!this.halfwayStep && this.delivered * 2 >= this.totalFood) this.halfwayStep = this.steps;
                }
            } else if (this.food[here]! > 0) {
                this.food[here]!--;
                ant.carrying = true;
            } else {
                let best = -1, bestScent = 0.05;
                if (random.next() < follow) {
                    // Trails lead from the food to the nest, so a searching ant only follows scent that leads away from the nest.
                    const away = Math.hypot(ant.x - this.nest.x, ant.y - this.nest.y);
                    for (let d = 0; d < 8; d++) {
                        const nx = ant.x + NEIGHBOURS[d]![0], ny = ant.y + NEIGHBOURS[d]![1];
                        if (!this.inside(nx, ny) || Math.hypot(nx - this.nest.x, ny - this.nest.y) <= away) continue;
                        // A tiny random bonus breaks ties without favouring a direction.
                        const s = this.scent[ny * SIZE + nx]! + random.next() * 0.01;
                        if (s > bestScent) { bestScent = s; best = d; }
                    }
                }
                if (best < 0) best = random.int(0, 7);
                const nx = ant.x + NEIGHBOURS[best]![0], ny = ant.y + NEIGHBOURS[best]![1];
                if (this.inside(nx, ny)) { ant.x = nx; ant.y = ny; }
            }
        }
        for (let i = 0; i < this.scent.length; i++) this.scent[i]! *= persistence;
    }

    /** What `nova sim` collects at the end of a run. */
    result(): Record<string, number | boolean> {
        return {
            delivered: this.delivered, steps: this.steps, completed: this.delivered >= this.totalFood,
            halfway: this.halfwayStep || this.steps, rate: Math.round((this.delivered / Math.max(1, this.steps)) * 1000) / 1000,
        };
    }

    /** A short text of the whole state, for tests and state hashes. */
    snapshot(): string {
        let text = `${this.steps}:${this.delivered}:`;
        for (const a of this.ants) text += `${a.x},${a.y},${a.carrying ? 1 : 0};`;
        return text;
    }
}
