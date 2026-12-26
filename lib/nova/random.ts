// Seeded random numbers. `nova.random` is the generator games should use; in deterministic mode
// (`seed=`, `deterministic=1` or an input replay) Math.random and Date.now are replaced so that they repeat as well.

import { native } from "nova-native";
import { time } from "./clock";

interface EngineConfig {
    deterministic: boolean;
    /** True when the run belongs to `nova sim`. */
    sim?: boolean;
    seed: number;
}

const config = (native as unknown as { config?: EngineConfig }).config ?? { deterministic: false, seed: 0 };

/** True when the engine runs in deterministic mode: fixed 1/60 s steps and seeded randomness. */
export const deterministic: boolean = config.deterministic;
/**
 * True under `nova sim`.
 *
 * @example
 * if (simulating) console.log("running under `nova sim`");
 */
export const simulating: boolean = config.sim === true;

/** A xoshiro128** generator. Same seed, same sequence. */
export class Random {
    private s0 = 0;
    private s1 = 0;
    private s2 = 0;
    private s3 = 0;

    /** @param seed any integer; expanded to the full 128-bit state with splitmix32. */
    constructor(seed: number) {
        this.reseed(seed);
    }

    /** Restarts the sequence from `seed`. */
    reseed(seed: number): void {
        let x = seed >>> 0 || 0x9e3779b9;
        const next = (): number => {
            x = (x + 0x9e3779b9) >>> 0;
            let z = x;
            z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
            z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
            return (z ^ (z >>> 16)) >>> 0;
        };
        this.s0 = next();
        this.s1 = next();
        this.s2 = next();
        this.s3 = next();
    }

    /** Next 32-bit unsigned integer. */
    nextUint32(): number {
        const rotl = (v: number, k: number): number => ((v << k) | (v >>> (32 - k))) >>> 0;
        const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
        const t = (this.s1 << 9) >>> 0;
        this.s2 = (this.s2 ^ this.s0) >>> 0;
        this.s3 = (this.s3 ^ this.s1) >>> 0;
        this.s1 = (this.s1 ^ this.s2) >>> 0;
        this.s0 = (this.s0 ^ this.s3) >>> 0;
        this.s2 = (this.s2 ^ t) >>> 0;
        this.s3 = rotl(this.s3, 11);
        return result;
    }

    /** Uniform float in [0, 1). */
    next(): number {
        return this.nextUint32() / 4294967296;
    }

    /** Uniform float in [min, max). */
    range(min: number, max: number): number {
        return min + (max - min) * this.next();
    }

    /** Uniform integer in [min, max] (both inclusive). */
    int(min: number, max: number): number {
        return min + Math.floor(this.next() * (max - min + 1));
    }

    /** Resume from four unsigned 32-bit words. Invalid or all-zero input leaves the generator untouched.
     * @example const point = random.state; random.next(); random.restore(point);
     */
    restore(words: readonly number[]): void {
        if (!Array.isArray(words) || words.length !== 4 || ![0, 1, 2, 3].every(i =>
            Object.hasOwn(words, i) && Number.isInteger(words[i]) && words[i] >= 0 && words[i] <= 0xffffffff)
            || !words.some(Boolean)) throw new RangeError("invalid Random state");
        [this.s0, this.s1, this.s2, this.s3] = words;
    }

    /** The generator state, for state hashes and save games. */
    get state(): readonly number[] {
        return [this.s0, this.s1, this.s2, this.s3];
    }
}

/** The shared generator. Seeded from `seed=` in deterministic mode, from the clock otherwise. */
export const random = new Random(config.deterministic ? config.seed : (Date.now() ^ 0x5bd1e995) >>> 0);

const mathRandom = new Random(config.seed ^ 0x2545f491);
const nextMath = (): number => mathRandom.next();

/** Internal access only while Nova owns the deterministic Math.random binding.
 * @example const saved = controlledMathRandom()?.state;
 */
export function controlledMathRandom(): Random | null {
    return Math.random === nextMath ? mathRandom : null;
}

if (config.deterministic) {
    Math.random = nextMath;
    const epoch = 1_700_000_000_000;
    Date.now = (): number => epoch + Math.floor((time.frame * 1000) / 60);
}
