// Impact effects: a few GPU particle systems used in turns (a system emits its bursts at its current position, so one burst per system and frame;
// several systems of each kind take the events of a frame in order). Sparks fly from every blow, a flash and dust come with them, and dying
// enemies burst into embers. Every number is in the scene's radiance units (the exposure is low at dusk, so sparks are very bright).
import { ParticleSystem } from "nova";
import type { Renderer } from "nova";

type V3 = [number, number, number];

class Pool {
    private next = 0;
    constructor(readonly systems: ParticleSystem[]) {}
    take(): ParticleSystem {
        const s = this.systems[this.next]!;
        this.next = (this.next + 1) % this.systems.length;
        return s;
    }
}

export class Effects {
    private readonly sparks: Pool;
    private readonly flashes: Pool;
    private readonly dusts: Pool;
        /** Systems used since startup (for the performance log). */
    readonly count: number;

    constructor(renderer: Renderer) {
        const make = (n: number, o: (i: number) => ConstructorParameters<typeof ParticleSystem>[0]): Pool => new Pool(Array.from({ length: n }, (_, i) => {
            const s = new ParticleSystem({ rate: 0, ...o(i) });
            renderer.effects.add(s);
            return s;
        }));
        this.sparks = make(1, (i) => ({
            name: `sparks ${i}`, capacity: 900, shape: "point", speed: [4, 10], spread: 55, lifetime: [0.25, 0.55], sizeStart: 0.03, sizeEnd: 0.012, sizeRandom: 0.5,
            colorStart: [40, 14, 2.2, 1], colorEnd: [6, 0.6, 0, 0], gravity: [0, -13, 0], drag: 0.8, streak: 0.035, collision: { ground: 0.03, restitution: 0.35, friction: 0.4 },
            softDistance: 0.05, seed: 100 + i,
        }));
        this.flashes = make(1, (i) => ({
            name: `flash ${i}`, capacity: 32, shape: "sphere", size: [0.1, 0, 0], speed: [0, 0.4], spread: 180, lifetime: [0.07, 0.13], sizeStart: 0.5, sizeEnd: 0.15,
            colorStart: [60, 40, 20, 0.7], colorEnd: [10, 4, 1, 0], gravity: [0, 0, 0], softDistance: 0.05, maxRadius: 50, seed: 200 + i,
        }));
        this.dusts = make(1, (i) => ({
            name: `dust ${i}`, capacity: 400, shape: "sphere", size: [0.35, 0, 0], speed: [0.4, 2.4], spread: 80, lifetime: [0.7, 1.6], sizeStart: 0.16, sizeEnd: 0.5, sizeRandom: 0.5,
            colorStart: [0.55, 0.5, 0.44, 0.3], colorEnd: [0.4, 0.37, 0.33, 0], gravity: [0, 0.25, 0], drag: 1.6, turbulence: { strength: 1.2, scale: 1, speed: 0.6 },
            lit: true, softDistance: 0.4, maxRadius: 30, seed: 300 + i,
        }));
        this.count = 3;
    }

    private fire(s: ParticleSystem, pos: V3, dir: V3, n: number, patch: { spread?: number; speed?: [number, number]; size?: number } = {}): void {
        s.position = [pos[0], pos[1], pos[2]];
        s.direction = [dir[0], dir[1], dir[2]];
        if (patch.spread !== undefined) s.spread = patch.spread;
        if (patch.speed) s.speed = patch.speed;
        s.burst(n);
    }

    /** A blow that lands: sparks along the direction of the blow, a flash and (heavy) a puff of dust. */
    hit(pos: V3, dir: [number, number], heavy: boolean, metal = false): void {
        const d: V3 = [dir[0], 0.35, dir[1]];
        this.fire(this.sparks.take(), pos, d, heavy ? 60 : 26, { spread: heavy ? 70 : 50, speed: heavy ? [4, 10] : [3, 8] });
        this.fire(this.flashes.take(), pos, [0, 1, 0], 1);
        if (heavy) this.fire(this.dusts.take(), [pos[0], pos[1] - 0.6, pos[2]], [dir[0], 0.4, dir[1]], 8, { spread: 70, speed: [0.6, 2.2] });
        if (metal) this.fire(this.sparks.take(), pos, [-dir[0], 0.6, -dir[1]], 14, { spread: 80, speed: [3, 8] });
    }

    /** A prop breaks: dust and a few sparks. */
    propBreak(pos: V3, kind: string): void {
        this.fire(this.dusts.take(), pos, [0, 1, 0], kind === "crate" ? 14 : 26, { spread: 120, speed: [0.8, 3.4] });
        if (kind !== "crate") this.fire(this.dusts.take(), [pos[0], pos[1] + 0.4, pos[2]], [0, 1, 0], 14, { spread: 150, speed: [1, 4] });
        this.fire(this.sparks.take(), pos, [0, 1, 0], 16, { spread: 90, speed: [3, 8] });
    }

    /** An enemy dies: embers burst out of it (a drone leaves more dust, like smoke). */
    death(pos: V3, kind: string): void {
        this.fire(this.sparks.take(), pos, [0, 1, 0], kind === "brute" ? 140 : 90, { spread: 180, speed: kind === "drone" ? [3, 11] : [2, 8] });
        this.fire(this.flashes.take(), pos, [0, 1, 0], 1);
        this.fire(this.dusts.take(), [pos[0], kind === "drone" ? pos[1] : 0.1, pos[2]], [0, 1, 0], kind === "drone" ? 30 : 8, { spread: 100, speed: [0.5, 2] });
    }

    /** A step or a roll kicks a little dust. */
    footDust(pos: V3, n = 6): void {
        this.fire(this.dusts.take(), [pos[0], 0.08, pos[2]], [0, 1, 0], n, { spread: 70, speed: [0.3, 1.2] });
    }

    /** A bolt bursts on the hero, a wall or a prop. */
    boltHit(pos: V3): void {
        this.fire(this.sparks.take(), pos, [0, 1, 0], 18, { spread: 120, speed: [2, 7] });
        this.fire(this.flashes.take(), pos, [0, 1, 0], 1);
    }

    /** The hero is hurt: sparks fly from the body. */
    heroHurt(pos: V3, dir: [number, number]): void {
        this.fire(this.sparks.take(), [pos[0], pos[1] + 1.2, pos[2]], [dir[0], 0.4, dir[1]], 14, { spread: 70, speed: [2, 6] });
    }
}
