// In-engine test framework: describe / it / expect, Vitest style. Tests run inside the engine, so
// they can use every API (GPU, scene, input). `nova test <project>` bundles tests/**/*.test.ts, runs them headless
// and reports each test with its TS line.
//
//   import { describe, it, expect, nextFrame } from "nova/test";
//   describe("random", () => {
//       it("repeats for the same seed", () => { expect(new Random(1).next()).toBe(new Random(1).next()); });
//       it("survives a frame", async () => { await nextFrame(); expect(time.frame).toBeGreaterThan(0); });
//   });

import { onFrame, renderConfig } from "./app";
import { NovaError } from "./errors";
import { toPlain } from "./debug";

type TestFn = () => void | Promise<void>;
interface TestCase { name: string; fn: TestFn; skip: boolean }
interface Suite { name: string; tests: TestCase[]; before: TestFn[]; after: TestFn[] }

const suites: Suite[] = [];
const stack: Suite[] = [];

function currentSuite(): Suite {
    if (stack.length > 0) return stack[stack.length - 1]!;
    let root = suites.find((s) => s.name === "");
    if (!root) {
        root = { name: "", tests: [], before: [], after: [] };
        suites.push(root);
    }
    return root;
}

/** Groups tests. Nesting joins the names with " > ". */
export function describe(name: string, body: () => void): void {
    const parent = stack.length > 0 ? stack[stack.length - 1]!.name : "";
    const suite: Suite = { name: parent ? `${parent} > ${name}` : name, tests: [], before: [], after: [] };
    suites.push(suite);
    stack.push(suite);
    try {
        body();
    } finally {
        stack.pop();
    }
}

/** Defines a test. The function may be async; it may await {@link nextFrame}. */
export function it(name: string, fn: TestFn): void {
    currentSuite().tests.push({ name, fn, skip: false });
}
it.skip = (name: string, fn: TestFn): void => {
    currentSuite().tests.push({ name, fn, skip: true });
};
/** Alias of {@link it}. */
export const test = it;

/**
 * Runs `fn` before every test of the enclosing describe.
 *
 * @example
 * describe("scene", () => {
 *     let scene: Scene;
 *     beforeEach(() => { scene = new Scene(); });
 *     it("starts empty", () => { expect(scene.children.length).toBe(0); });
 * });
 */
export function beforeEach(fn: TestFn): void {
    currentSuite().before.push(fn);
}
/**
 * Runs `fn` after every test of the enclosing describe.
 *
 * @example
 * afterEach(() => { buffer.dispose(); });
 */
export function afterEach(fn: TestFn): void {
    currentSuite().after.push(fn);
}

/** Resolves after the engine ran one more frame (callbacks of that frame have run). */
export function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        const off = onFrame(() => {
            off();
            resolve();
        });
    });
}

/** Resolves after `count` more frames. */
export async function waitFrames(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await nextFrame();
}

// ---- expect -------------------------------------------------------------------------------------------------------

function show(value: unknown): string {
    try {
        const text = JSON.stringify(toPlain(value));
        return text === undefined ? String(value) : text.length > 200 ? text.slice(0, 200) + "..." : text;
    } catch {
        return String(value);
    }
}

function same(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** The matchers of {@link expect}. */
export interface Matchers {
    /** Same value (Object.is). */
    toBe(expected: unknown): void;
    /** Deep equality of plain data. */
    toEqual(expected: unknown): void;
    /** Within `10^-digits / 2` of `expected` (default 2 digits). */
    toBeCloseTo(expected: number, digits?: number): void;
    toBeGreaterThan(limit: number): void;
    toBeGreaterThanOrEqual(limit: number): void;
    toBeLessThan(limit: number): void;
    toBeLessThanOrEqual(limit: number): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    /** Array contains the item, or string contains the substring. */
    toContain(item: unknown): void;
    toHaveLength(length: number): void;
    /** The function throws; `match` is an exact error code, message substring or message RegExp. */
    toThrow(match?: string | RegExp): void;
    readonly not: Matchers;
}

function makeMatchers(actual: unknown, negate: boolean): Matchers {
    const check = (pass: boolean, description: string): void => {
        if (pass === negate) throw new NovaError("NV-TEST-0001", `expected ${show(actual)} ${negate ? "not " : ""}${description}`);
    };
    return {
        toBe: (e) => check(Object.is(actual, e), `to be ${show(e)}`),
        toEqual: (e) => check(same(actual, e), `to equal ${show(e)}`),
        toBeCloseTo: (e, digits = 2) => check(typeof actual === "number" && Math.abs(actual - e) < Math.pow(10, -digits) / 2, `to be close to ${e} (${digits} digits)`),
        toBeGreaterThan: (l) => check((actual as number) > l, `to be greater than ${l}`),
        toBeGreaterThanOrEqual: (l) => check((actual as number) >= l, `to be at least ${l}`),
        toBeLessThan: (l) => check((actual as number) < l, `to be less than ${l}`),
        toBeLessThanOrEqual: (l) => check((actual as number) <= l, `to be at most ${l}`),
        toBeTruthy: () => check(!!actual, "to be truthy"),
        toBeFalsy: () => check(!actual, "to be falsy"),
        toBeNull: () => check(actual === null, "to be null"),
        toBeUndefined: () => check(actual === undefined, "to be undefined"),
        toBeDefined: () => check(actual !== undefined, "to be defined"),
        toContain: (item) => check(typeof actual === "string" ? actual.includes(item as string) : Array.isArray(actual) && actual.some((x) => same(x, item)), `to contain ${show(item)}`),
        toHaveLength: (n) => check((actual as { length?: number })?.length === n, `to have length ${n}`),
        toThrow: (match) => {
            let thrown: unknown;
            let didThrow = false;
            try {
                (actual as () => void)();
            } catch (error) {
                didThrow = true;
                thrown = error;
            }
            const message = thrown instanceof Error ? thrown.message : String(thrown);
            const code = (thrown as { code?: unknown } | null)?.code;
            const matches = didThrow && (match === undefined || (typeof match === "string" ? code === match || message.includes(match) : match.test(message)));
            const detail = typeof code === "string" && !message.includes(code) ? `${code}: ${message}` : message;
            if (matches === negate) {
                throw new NovaError("NV-TEST-0001", `expected the function ${negate ? "not " : ""}to throw${match !== undefined ? ` ${String(match)}` : ""}, ${didThrow ? `it threw: ${detail}` : "it did not throw"}`);
            }
        },
        get not(): Matchers {
            return makeMatchers(actual, !negate);
        },
    };
}

/** Starts an assertion: `expect(value).toBe(3)`. */
export function expect(actual: unknown): Matchers {
    return makeMatchers(actual, false);
}

// ---- runner -------------------------------------------------------------------------------------------------------

/** Result of one test. */
export interface TestResult {
    name: string;
    status: "passed" | "failed" | "skipped";
    ms: number;
    error?: string;
    /** Top TS stack frame of the failure ("file:line:col"). */
    location?: string;
}

/** Result of a whole run; published on `globalThis.__novaTests` for `nova test`. */
export interface TestReport {
    /** Actual startup upscaler, not a claim about the renderer used in any test. */
    startupUpscaler?: string;
    done: boolean;
    /** Currently running test, including its cleanup hooks. */
    current?: string;
    passed: number;
    failed: number;
    skipped: number;
    tests: TestResult[];
}

const report: TestReport = { startupUpscaler: renderConfig.upscaler, done: false, passed: 0, failed: 0, skipped: 0, tests: [] };
(globalThis as unknown as { __novaTests: TestReport }).__novaTests = report;

function firstFrame(error: unknown): string | undefined {
    const lines = String((error as Error)?.stack ?? "").split("\n").slice(1);
    for (const line of lines) {
        const open = line.lastIndexOf("(");
        const where = open >= 0 ? line.slice(open + 1, line.lastIndexOf(")")) : line.replace(/^\s*at\s+/, "").trim();
        if (where && !where.includes("/lib/nova/")) return where;
    }
    return undefined;
}

/**
 * Runs registered tests in order. Optional synchronous observer receives the current test before each start.
 * The returned report includes all outcomes and cleanup errors, even without an interactive control pipe.
 *
 * @example
 * const report = await runAll();
 * console.log(report.passed, report.failed, report.skipped);
 */
export async function runAll(onStart?: (state: Readonly<TestReport>) => void): Promise<TestReport> {
    const filter = String((globalThis as unknown as { __novaTestFilter?: string }).__novaTestFilter ?? "");
    for (const suite of suites) {
        for (const t of suite.tests) {
            const name = suite.name ? `${suite.name} > ${t.name}` : t.name;
            if (filter && !name.includes(filter)) continue;
            if (t.skip) {
                report.skipped++;
                report.tests.push({ name, status: "skipped", ms: 0 });
                continue;
            }
            report.current = name;
            onStart?.(report);
            const start = performance.now();
            let failure: unknown;
            let failed = false;
            try {
                for (const f of suite.before) await f();
                await t.fn();
            } catch (error) { failed = true; failure = error; }
            for (const f of suite.after) {
                try { await f(); } catch (error) {
                    if (!failed) { failure = error; failed = true; }
                    else failure = new Error(`${String(failure)}; cleanup failed: ${String(error)}`);
                }
            }
            try {
                if (failed) throw failure;
                report.passed++;
                report.tests.push({ name, status: "passed", ms: performance.now() - start });
            } catch (error) {
                report.failed++;
                const location = firstFrame(error);
                report.tests.push({
                    name,
                    status: "failed",
                    ms: performance.now() - start,
                    error: error instanceof Error ? error.message : String(error),
                    ...(location ? { location } : {}),
                });
            }
        }
    }
    delete report.current;
    report.done = true;
    return report;
}
