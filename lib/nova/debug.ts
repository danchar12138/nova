// Debug and observation API: registered parameters, a scene registry for ctl scene.*,
// state hashes for determinism checks, and the dispatcher behind `nova ctl`.
//
//   import { param, debugScene, registerState } from "nova";
//   const speed = param("player.speed", 4, { min: 0, max: 20, description: "metres per second" });
//   debugScene.register({ name: "player", type: "Mesh", tags: ["hero"], state: () => ({ x: player.x, y: player.y }) });
//   registerState("player", () => ({ x: player.x, y: player.y }));
//   // then:  nova ctl param.set key=player.speed value=8     nova ctl scene.query name=player     nova ctl state.hash

import { time } from "./clock";
import { GpuBuffer, GpuTexture, copyBuffer, copyTexture } from "./gpu";
import { NovaError } from "./errors";
import { controlledMathRandom, Random, random } from "./random";

// ---- parameters ---------------------------------------------------------------------------------------------------

/** Limits and documentation of a parameter. */
export interface ParamOptions {
    /** Smallest allowed value (numbers only). */
    min?: number;
    /** Largest allowed value (numbers only). */
    max?: number;
    /** Suggested step for UI sliders (numbers only). */
    step?: number;
    /** What the parameter does, with its unit. Shown by `ctl param.list`. */
    description?: string;
}

type ParamValue = number | boolean | string;
type Binding<T extends ParamValue> = { name: string; get: () => T; set: (value: T) => void; options?: ParamOptions };

/** One live ctl parameter. get reads the current value; only explicit writes call set. Limits constrain writes. */
export type ParamBinding = Binding<number> | Binding<boolean> | Binding<string>;

const live = new WeakMap<object, ParamBinding>();
const edits = new WeakMap<object, ParamValue>();

// Shared validation keeps construction independent of overridable assignment methods.
function validateParamValue(name: string, current: unknown, next: unknown, options: ParamOptions): void {
    if (typeof current !== "number" && typeof current !== "boolean" && typeof current !== "string") {
        throw new NovaError("NV-CTL-0001", `param '${name}' initial value must be a number, boolean or string`);
    }
    if (typeof next !== typeof current) {
        throw new NovaError("NV-CTL-0001", `param '${name}' is a ${typeof current}, got ${typeof next}`);
    }
    if (typeof next === "number") {
        if (!Number.isFinite(next)) throw new NovaError("NV-CTL-0001", `param '${name}' must be a finite number`);
        const { min, max } = options;
        if ((min !== undefined && next < min) || (max !== undefined && next > max)) {
            throw new NovaError("NV-CTL-0001", `param '${name}' must be between ${min ?? "-inf"} and ${max ?? "inf"}, got ${next}`);
        }
    }
}

/**
 * A named value that `nova ctl param.set` can change while the game runs.
 *
 * @example
 * const speed = param("player.speed", 5, { min: 0, max: 20 });   // `nova ctl param.set` can change it
 * const stop = speed.onChange((v) => console.log("speed is now", v));
 * speed.value = 8;
 */
export class Param<T extends number | boolean | string> {
    private current: T;
    private readonly listeners = new Set<(value: T) => void>();

    constructor(readonly name: string, initial: T, readonly options: ParamOptions = {}) {
        validateParamValue(name, initial, initial, options);
        this.current = initial;
    }

    /** The current value. Assigning validates type and range and notifies listeners. */
    get value(): T {
        const binding = live.get(this);
        if (!binding) return this.current;
        const actual = binding.get();
        validateParamValue(this.name, this.current, actual, {});
        return actual as T;
    }
    set value(next: T) {
        this.assign(next);
    }

    /** Calls `callback` after assignment with the effective value. Live sources are not polled for changes. Returns an unsubscribe function. */
    onChange(callback: (value: T) => void): () => void {
        this.listeners.add(callback);
        return () => void this.listeners.delete(callback);
    }

    /** Engine internal: sets the value from an untyped source (ctl). Throws NV-CTL-0001 on a wrong type or range. */
    assign(next: unknown): void {
        validateParamValue(this.name, this.current, next, this.options);
        const previous = this.current;
        const binding = live.get(this);
        if (binding) {
            binding.set(next as never); // The primitive type was checked against the registration above.
            this.current = this.value;
            edits.set(this, this.current);
        } else this.current = next as T;
        try {
            for (const listener of [...this.listeners]) listener(this.current);
        } catch (error) {
            // A project setter may have external effects. Never pretend they rolled back.
            if (!binding) this.current = previous;
            throw error;
        }
    }
}

const registry = new Map<string, Param<number | boolean | string>>();
const savedParams = new Map<string, ParamValue>(import.meta.hot?.data["novaParams"] as [string, ParamValue][] | undefined);
const savedEdits = new Map<string, ParamValue>(import.meta.hot?.data["novaEdits"] as [string, ParamValue][] | undefined);
import.meta.hot?.dispose(data => {
    const values: [string, ParamValue][] = [], overrides: [string, ParamValue][] = [];
    for (const [name, p] of registry) {
        if (!live.has(p)) values.push([name, p.value]);
        else if (edits.has(p)) {
            try {
                const value = p.value;
                if (value === edits.get(p)) overrides.push([name, value]);
            } catch (error) { console.warn(`NV-CTL-0001: cannot save '${name}': ${error}`); }
        }
    }
    data["novaParams"] = values;
    data["novaEdits"] = overrides;
});

function restore(p: Param<ParamValue>, saved: Map<string, ParamValue>): void {
    const value = saved.get(p.name);
    if (value === undefined) return;
    saved.delete(p.name);
    try { p.assign(value); }
    catch (error) { console.warn(`NV-CTL-0001: could not restore '${p.name}' = ${value}: ${error}`); }
}

/**
 * Exposes project-owned properties through param.get/list/set without copying them each frame. Only explicit
 * assignments still matching the live value are restored on hot reload. Duplicate names are rejected as a group.
 * Returns a detach function; detached handles no longer write to the project or appear in ctl.
 * @example
 * const stop = bindParams([{ name: "simulation.rate", get: () => rate, set: (v: number) => { rate = v; }, options: {min: 0} }]);
 * stop();
 */
export function bindParams(bindings: readonly ParamBinding[]): () => void {
    const entries = new Map<string, Param<ParamValue>>();
    for (const binding of bindings) {
        const { name } = binding;
        if (registry.has(name) || entries.has(name)) throw new NovaError("NV-CTL-0001", `param '${name}' is already registered; detach it or choose a different name`);
        const p = new Param<ParamValue>(name, binding.get(), binding.options);
        live.set(p, binding);
        entries.set(name, p);
    }
    for (const [name, p] of entries) registry.set(name, p);
    for (const p of entries.values()) restore(p, savedEdits);
    return () => {
        for (const [name, p] of entries) {
            live.delete(p);
            registry.delete(name);
        }
        entries.clear();
    };
}

/**
 * Registers a parameter that ctl (and later the editor UI) can read and write. Registering the same name again returns
 * the existing parameter when its runtime type matches. Values survive hot reloads.
 * Primitive defaults infer number, boolean or string so later edits remain type-safe.
 * An explicit type argument can restrict project code to a union of named choices.
 * Initial values must satisfy the same type, finite-number and range checks as later assignments.
 * Numeric units are project-defined and can be documented in options.description.
 *
 * @example
 * const speed = param("player.speed", 5, { min: 0, max: 20, description: "metres per second" });
 * speed.value = 8;
 */
export function param(name: string, initial: number, options?: ParamOptions): Param<number>;
/** Registers a boolean parameter. @example const enabled = param("render.enabled", true); enabled.value = false; */
export function param(name: string, initial: boolean, options?: ParamOptions): Param<boolean>;
/** Registers a text parameter. @example const label = param("label", "draft"); label.value = "ready"; */
export function param(name: string, initial: string, options?: ParamOptions): Param<string>;
/** Registers an explicitly typed parameter. Runtime ctl validates primitive type and numeric range, while union choices are a TypeScript constraint. @example const mode = param<"a" | "b">("mode", "a"); */
export function param<T extends number | boolean | string>(name: string, initial: T, options?: ParamOptions): Param<T>;
/** Registers or retrieves a typed, named runtime parameter; numeric units are project-defined. */
export function param<T extends number | boolean | string>(name: string, initial: T, options: ParamOptions = {}): Param<T> {
    const existing = registry.get(name);
    if (existing) {
        const type = typeof existing.value;
        if (type !== typeof initial) {
            throw new NovaError("NV-CTL-0001", `param '${name}' is already registered as ${type}, got ${typeof initial}`);
        }
        return existing as unknown as Param<T>;
    }
    const created = new Param<T>(name, initial, options);
    const entry = created as unknown as Param<ParamValue>;
    restore(entry, savedParams);
    registry.set(name, entry);
    return created;
}

// ---- scene registry -----------------------------------------------------------------------------------------------

/** An object the game makes visible to `ctl scene.dump` and `scene.query`. */
export interface DebugObject {
    /** Name; names should be unique among siblings. */
    name: string;
    /** Kind of object, for example "Mesh" or "Light". */
    type?: string;
    /** Free-form labels for scene.query. */
    tags?: readonly string[];
    /** Returns the current component state as plain data (positions in metres, angles in radians). */
    state?: () => unknown;
    children?: readonly DebugObject[];
}

const roots = new Set<DebugObject>();

/** Registry of observable objects. Objects are explicitly registered and removed by their owner. */
export const debugScene = {
    /** Adds a root object. @returns a function that removes it. */
    register(object: DebugObject): () => void {
        roots.add(object);
        return () => void roots.delete(object);
    },
};

/** Converts any value to plain JSON-compatible data; cycles and functions become strings. */
export function toPlain(value: unknown, depth = 6, seen: Set<unknown> = new Set()): unknown {
    if (value === undefined || value === null) return null;
    const t = typeof value;
    if (t === "number") return Number.isFinite(value as number) ? value : String(value);
    if (t === "string" || t === "boolean") return value;
    if (t === "bigint") return String(value);
    if (t === "function" || t === "symbol") return `[${t}]`;
    if (depth <= 0) return "[depth limit]";
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    let out: unknown;
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        out = Array.from(value as unknown as ArrayLike<number>);
    } else if (Array.isArray(value)) {
        out = value.map((v) => toPlain(v, depth - 1, seen));
    } else if (value instanceof Map) {
        out = Object.fromEntries([...value].map(([k, v]) => [String(k), toPlain(v, depth - 1, seen)]));
    } else if (value instanceof Set) {
        out = [...value].map((v) => toPlain(v, depth - 1, seen));
    } else {
        const entries: Array<[string, unknown]> = [];
        for (const key of Object.keys(value as object)) entries.push([key, toPlain((value as Record<string, unknown>)[key], depth - 1, seen)]);
        out = Object.fromEntries(entries);
    }
    seen.delete(value);
    return out;
}

// Inspection can summarize values; an assertion must not confuse an inspection label with the actual value.
function replayValue(value: unknown, path = "$", ancestors = new Set<object>(), jsonOnly = false): unknown {
    const reject = (reason: string): never => {
        throw new NovaError("NV-CTL-0002", `replay value at ${path}: ${reason}; return explicit JSON data`);
    };
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : reject("non-finite number");
    if (typeof value !== "object") return reject(typeof value);
    if (ancestors.has(value)) return reject("circular reference");
    if (ancestors.size >= 128) return reject("nesting exceeds 128 containers");
    ancestors.add(value);
    let result: unknown;
    if (jsonOnly && ArrayBuffer.isView(value)) return reject("serialize typed arrays as JSON arrays");
    if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
        const items = value as ArrayLike<unknown>;
        const names = Object.getOwnPropertyNames(value);
        if (names.length !== items.length + (Array.isArray(value) ? 1 : 0)) return reject("sparse array or extra properties");
        const copy: unknown[] = [];
        for (let i = 0; i < items.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(items, i)) return reject(`missing element ${i}`);
            copy.push(replayValue(items[i], `${path}[${i}]`, ancestors, jsonOnly));
        }
        result = copy;
    } else {
        const proto = Object.getPrototypeOf(value);
        if (proto !== null && proto !== Object.prototype) return reject("not a plain object");
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record);
        if (Object.getOwnPropertyNames(record).length !== keys.length) return reject("non-enumerable property");
        result = Object.fromEntries(keys.map(key => [key, replayValue(record[key], `${path}[${JSON.stringify(key)}]`, ancestors, jsonOnly)]));
    }
    if (Object.getOwnPropertySymbols(value).length) return reject("symbol property");
    ancestors.delete(value);
    return result;
}

function describeObject(object: DebugObject, depth: number): unknown {
    const out: Record<string, unknown> = { name: object.name, type: object.type ?? "Object", tags: object.tags ?? [] };
    if (object.state) {
        try {
            out["state"] = toPlain(object.state());
        } catch (error) {
            out["state"] = `[state() threw: ${String(error)}]`;
        }
    }
    if (object.children && object.children.length > 0) {
        out["children"] = depth > 0 ? object.children.map((c) => describeObject(c, depth - 1)) : `[${object.children.length} children]`;
    }
    return out;
}

function findByPath(path: string): DebugObject | undefined {
    const parts = path.split("/").filter((p) => p.length > 0);
    let level: readonly DebugObject[] = [...roots];
    let found: DebugObject | undefined;
    for (const part of parts) {
        found = level.find((o) => o.name === part);
        if (!found) return undefined;
        level = found.children ?? [];
    }
    return found;
}

// ---- deterministic state hash -------------------------------------------------------------------------------------

type Registration = { get: () => unknown; set?: (value: unknown) => void };
const states = new Map<string, Registration>();
let busy = false;

function stateError(message: string): never {
    throw new NovaError("NV-CTL-0002", `state: ${message}`);
}

/**
 * Include a pure getter in state.hash and state.capture. To restore, provide a synchronous setter
 * for detached JSON data. Validate external values before assignment. Never perform I/O in setters.
 * Serialize typed arrays explicitly or pass views to {@link branchState} for a local trial. Unregister with the returned function.
 * @example const off = registerState("position", () => ({ x }), value => { x = value.x; });
 */
export function registerState<T>(name: string, getter: () => T, setter?: (value: T) => void): () => void {
    if (busy) stateError("cannot register during capture, branch or restore");
    if (setter?.constructor.name === "AsyncFunction") stateError("setter must be synchronous");
    const entry: Registration = { get: getter, set: setter as Registration["set"] };
    states.set(name, entry);
    return () => {
        if (busy) stateError("cannot unregister during capture, branch or restore");
        if (states.get(name) === entry) states.delete(name);
    };
}

function canonical(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    const keys = Object.keys(value as object).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical((value as Record<string, unknown>)[k])).join(",") + "}";
}

function fnv1a64(text: string): string {
    let hash = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash ^ BigInt(text.charCodeAt(i))) * prime) & mask;
    }
    return hash.toString(16).padStart(16, "0");
}

/** Hash of registered state, frame, `nova.random` and the engine-controlled Math.random stream when installed.
 * `bench branch=FRAME:PARAM=VALUE` checks these hashes and rendered frames across isolated replays. */
export function stateHash(): { hash: string; frame: number; states: string[] } {
    const snapshot: Record<string, unknown> = Object.create(null);
    for (const [name, { get: getter }] of [...states].sort(([a], [b]) => (a < b ? -1 : 1))) snapshot[name] = toPlain(getter());
    const text = canonical({ frame: time.frame, random: random.state, mathRandom: controlledMathRandom()?.state ?? null, states: snapshot });
    return { hash: fnv1a64(text), frame: time.frame, states: [...states.keys()] };
}

/** JSON snapshot of registered data and Nova-owned random streams. Frame is provenance only.
 * @example const point: StateSnapshot = captureState();
 */
export interface StateSnapshot {
    version: 1;
    frame: number;
    random: readonly number[];
    /** Null for host or project-owned Math.random. */
    mathRandom: readonly number[] | null;
    states: Record<string, unknown>;
    /** These values must still match at restore time. */
    readOnly: string[];
}

function readState(): StateSnapshot {
    const data: Record<string, unknown> = Object.create(null);
    const readOnly: string[] = [];
    for (const [name, entry] of states) {
        data[name] = replayValue(entry.get(), name, new Set(), true);
        if (!entry.set) readOnly.push(name);
    }
    return {version: 1, frame: time.frame, random: random.state, mathRandom: controlledMathRandom()?.state ?? null,
            states: data, readOnly: readOnly.sort()};
}

function exclusive<T>(operation: () => T): T {
    if (busy) stateError("nested capture or restore during a state operation");
    busy = true;
    try { return operation(); } finally { busy = false; }
}

/** Capture registered JSON values and Nova random streams. Excludes time, input, devices and GPU histories.
 * @example const point = captureState(); simulate(); restoreState(point);
 */
export function captureState(): StateSnapshot {
    return exclusive(readState);
}

function differences(a: StateSnapshot, b: StateSnapshot): string[] {
    const keys = [...states.keys()].filter(k => canonical(a.states[k]) !== canonical(b.states[k]));
    const result = keys.map(k => `states[${JSON.stringify(k)}]`);
    if (canonical(a.random) !== canonical(b.random)) result.push("random");
    if (canonical(a.mathRandom) !== canonical(b.mathRandom)) result.push("Math.random");
    return result;
}

function applyState(target: StateSnapshot, rollback: boolean, beforeReadback?: () => void): string[] {
    const errors: string[] = [];
    for (const [name, entry] of states) {
        if (!entry.set) continue;
        try {
            const result: unknown = entry.set(replayValue(target.states[name], name));
            if (result instanceof Promise) stateError("setter must be synchronous");
        } catch (err) {
            if (!rollback) stateError(`${name}: ${String(err)}`);
            errors.push(`${name}: ${String(err)}`);
        }
    }
    beforeReadback?.();
    random.restore(target.random);
    if (target.mathRandom) controlledMathRandom()?.restore(target.mathRandom);
    const diff = differences(target, readState());
    if (diff.length) errors.push(`readback differs at ${diff.join(", ")}`);
    return errors;
}

/** Restore registered simulation state (还原状态快照) through project setters and verify JSON readback. Changed read-only data blocks writes.
 * Failed setters trigger best-effort rollback. External effects, engine frame and GPU history never rewind.
 * @example const point = captureState(); simulate(); const report = restoreState(point);
 */
export function restoreState(snapshot: StateSnapshot): {fromFrame: number; frame: number; restored: string[]; mathRandom: boolean} {
    return exclusive(() => {
        const target = replayValue(snapshot, "$", new Set(), true) as StateSnapshot;
        const before = readState();
        const keys = (v: object) => canonical(Object.keys(v).sort());
        if (!target || target.version !== 1 || keys(target) !== keys(before) || !Number.isSafeInteger(target.frame)
            || target.frame < 0 || !target.states || typeof target.states !== "object" || Array.isArray(target.states)
            || keys(target.states) !== keys(before.states) || canonical(target.readOnly) !== canonical(before.readOnly)
            || (target.mathRandom === null) !== (before.mathRandom === null)) stateError("snapshot or registrations incompatible");
        const check = new Random(1);
        check.restore(target.random);
        if (target.mathRandom !== null) check.restore(target.mathRandom);
        for (const name of before.readOnly) {
            if (canonical(before.states[name]) !== canonical(target.states[name])) stateError(`read-only state changed: ${name}`);
        }
        try {
            const errors = applyState(target, false);
            if (errors.length) stateError(errors.join(", "));
        } catch (err) {
            let failures: string[];
            try { failures = applyState(before, true); } catch (failure) { failures = [String(failure)]; }
            stateError(`${String(err)}. Rollback ${failures.length ? "incomplete: " + failures.join(", ") : "verified for registered data and Nova RNGs"}`);
        }
        return {fromFrame: target.frame, frame: time.frame, restored: [...states.keys()].filter(k => states.get(k)?.set),
                mathRandom: target.mathRandom !== null};
    });
}

type TrialResource = GpuBuffer | GpuTexture;

// Readbacks snapshot the two copies at this command, even if the caller immediately continues rendering.
// Native staging clears texture row padding. Report the first differing byte in the readback layout.
async function verifyCopy(resource: TrialResource, backup: TrialResource) {
    const [a,b] = await Promise.all([backup.read(),resource.read()]);
    const expected = new Uint8Array(a instanceof ArrayBuffer ? a : a.data);
    const actual = new Uint8Array(b instanceof ArrayBuffer ? b : b.data);
    if (expected.length !== actual.length) stateError(`${resource.name}: readback length changed`);
    for (let i=0; i<expected.length; i++) if (expected[i] !== actual[i])
        stateError(`${resource.name}: restored byte ${i} is ${actual[i]}, expected ${expected[i]}`);
    return {id:resource.id, name:resource.name, bytes:expected.length};
}

function saveResource(resource: TrialResource) {
    const name = `branch: ${resource.name}`;
    if (resource instanceof GpuBuffer) {
        const sampled = [...resource.sampledTextures], storage = [...resource.storageTextures];
        const backup = new GpuBuffer({size:resource.size, usage:resource.usage, stride:resource.stride, name});
        return {resource, backup, capture:()=>copyBuffer(resource,backup,resource.size), restore:()=>{
            copyBuffer(backup,resource,resource.size);
            resource.sampledTextures = sampled;
            resource.storageTextures = storage;
            if (sampled.some(t=>t.disposed) || storage.some(t=>t.disposed)) stateError("original texture dependency was disposed");
        }};
    }
    const {width,height,depth,arrayLayers,mipLevels,format,usage} = resource;
    const backup = new GpuTexture({width,height,depth,arrayLayers,mipLevels,format,usage,name});
    return {resource, backup, capture:()=>copyTexture(resource,backup), restore:()=>copyTexture(backup,resource)};
}

/** Run a synchronous local experiment and rewind in recording order (同帧分支、回滚、替换算法). Includes
 * registered JSON and Nova RNGs as in {@link captureState}, plus only the specified binary views and GPU resources.
 * Return independent data or wrap pending reads in an object, e.g. {image:output.read()}. The result passes through by reference.
 * No nested state operations, async callbacks, detached views, disposed inputs or concurrent writes. Read-only
 * registrations must match after restoration. A thrown trial still attempts rollback but skips GPU readback.
 * GPU commands cost one temporary resource and two full copies per unique input. Buffer dependency lists are
 * restored, referenced textures need separate inclusion. GPU restoration is queued, not proven until you await
 * `verified` with verifyGpu:true (two full readbacks per input, 2D single-level textures only, keep ticking).
 * Does not restore clocks, input, audio, physics, renderer internals, external I/O or other side effects.
 * Use `bench branch=FRAME:PARAM=VALUE` for isolated replays of those paths.
 * @example const trial = branchState(() => { step(); return score(); }, {views:[positions], gpu:[history], verifyGpu:true});
 * await trial.verified;
 */
export function branchState<T>(run: () => T, options: {
    views?: readonly ArrayBufferView[];
    gpu?: readonly (GpuBuffer | GpuTexture)[];
    verifyGpu?: boolean;
} = {}) {
    return exclusive(() => {
        if (run.constructor.name === "AsyncFunction") stateError("branch callback must be synchronous");
        const point = readState(), resources = [...new Set(options.gpu)], verify = options.verifyGpu ?? false;
        if (typeof verify !== "boolean") stateError("verifyGpu must be boolean");
        for (const item of resources) {
            if (!(item instanceof GpuBuffer || item instanceof GpuTexture) || item.disposed) stateError("expected a live GPU buffer or texture");
            if (verify && item instanceof GpuTexture && (item.depth !== 1 || item.arrayLayers !== 1 || item.mipLevels !== 1))
                stateError(`${item.name}: verifyGpu requires a single-level 2D texture`);
        }
        const views = [...new Set(options.views)].map(v=>{
            if (!ArrayBuffer.isView(v) || !(v.buffer instanceof ArrayBuffer)) stateError("expected a private binary view");
            const bytes = new Uint8Array(v.buffer,v.byteOffset,v.byteLength);
            return {bytes,original:bytes.slice()};
        });
        const copies: ReturnType<typeof saveResource>[] = [];
        try {
            for (const item of resources) copies.push(saveResource(item));
            for (const item of copies) item.capture();
            let result: T, after: StateSnapshot;
            const errors: string[] = [];
            let failure: unknown;
            try {
                result = run();
                if (result instanceof Promise) stateError("branch callback must be synchronous");
                after = readState();
            } catch (err) {
                failure = err;
                throw err;
            } finally {
                // A setter can write into a view. Restore raw storage last, then check all getters
                // against the final contents, including registered values derived from those bytes.
                try {
                    errors.push(...applyState(point,true,()=>{
                        for (const [i,{bytes,original}] of views.entries()) {
                            try { bytes.set(original); } catch (err) { errors.push(`view ${i}: ${String(err)}`); }
                        }
                    }));
                } catch (err) { errors.push(String(err)); }
                for (const copy of copies) {
                    try { copy.restore(); } catch (err) { errors.push(`${copy.resource.name}: ${String(err)}`); }
                }
                if (errors.length) stateError(`${failure === undefined ? "" : String(failure) + ". "}branch rollback incomplete: ${errors.join(", ")}`);
            }
            const verified = verify ? Promise.all(copies.map(c=>verifyCopy(c.resource,c.backup))) : null;
            return {result, after, verified, gpuResources:copies.length, viewBytes:views.reduce((n,v)=>n+v.original.length,0)};
        } finally {
            for (const {backup} of copies) backup.dispose();
        }
    });
}

// ---- graphs -------------------------------------------------------------------------------------------------------

const graphs: Array<WeakRef<{ describe(): unknown }>> = [];

/**
 * Engine internal: lets `ctl graph.get` list a render graph.
 *
 * @example
 * registerGraph(graph);   // `graph.describe()` is what `nova ctl graph.get` returns
 */
export function registerGraph(graph: { describe(): unknown }): void {
    graphs.push(new WeakRef(graph));
}

// ---- ctl dispatcher -----------------------------------------------------------------------------------------------

function need<T>(params: Record<string, unknown>, key: string, type: string): T {
    const v = params[key];
    if (typeof v !== type) throw new NovaError("NV-CTL-0001", `missing or wrong '${key}': expected ${type}`);
    return v as T;
}

function ctl(method: string, rawParams: unknown): unknown {
    const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
    switch (method) {
        case "replay.check": {
            const code = need<string>(params, "code", "string");
            try { return { value: replayValue((0, eval)(code)) }; }
            catch (error) { return { error: String(error) }; }
        }
        case "eval": {
            const code = need<string>(params, "code", "string");
            // Indirect eval: runs in the global scope, so objects the game put on globalThis are reachable.
            const result = (0, eval)(code);
            return toPlain(result);
        }
        case "graphics.get":
            return (globalThis as { __novaGraphics?: unknown }).__novaGraphics ?? null;
        case "scene.render": {
            const renderer = (globalThis as { __novaPresented?: import("./render/renderer").Renderer }).__novaPresented;
            if (!renderer) throw new NovaError("NV-CTL-0001", "no live presenting renderer");
            return renderer.sceneSnapshot(params.offset as number | undefined, params.limit as number | undefined, params.audit as boolean | undefined);
        }
        case "scene.dump": {
            const depth = typeof params["depth"] === "number" ? (params["depth"] as number) : 4;
            if (typeof params["root"] === "string") {
                const found = findByPath(params["root"]);
                if (!found) throw new NovaError("NV-CTL-0001", `scene.dump: no object at path '${params["root"]}'`);
                return describeObject(found, depth);
            }
            return [...roots].map((o) => describeObject(o, depth));
        }
        case "scene.query": {
            const name = params["name"], type = params["type"], tag = params["tag"];
            if (name === undefined && type === undefined && tag === undefined) {
                throw new NovaError("NV-CTL-0001", "scene.query needs one of name, type or tag");
            }
            const matches: unknown[] = [];
            const visit = (o: DebugObject, path: string): void => {
                const here = path ? `${path}/${o.name}` : o.name;
                if ((name === undefined || o.name === name) && (type === undefined || o.type === type) &&
                    (tag === undefined || (o.tags ?? []).includes(tag as string))) {
                    matches.push({ path: here, ...(describeObject(o, 0) as object) });
                }
                for (const child of o.children ?? []) visit(child, here);
            };
            for (const root of roots) visit(root, "");
            return matches;
        }
        case "param.list":
            return [...registry.values()].map(p => {
                const value = p.value;
                return { ...p.options, name: p.name, value, type: typeof value, live: live.has(p) };
            });
        case "param.get":
        case "param.set": {
            const key = need<string>(params, "key", "string");
            const p = registry.get(key);
            if (!p) throw new NovaError("NV-CTL-0001", `${method}: no parameter '${key}'. Use param.list to inspect live bindings.`);
            if (method === "param.set") p.assign(params["value"]);
            return p.value;
        }
        case "graph.get":
            return graphs.map((g) => g.deref()?.describe()).filter((d) => d !== undefined);
        case "state.capture":
            return captureState();
        case "state.restore":
            return restoreState(need<StateSnapshot>(params, "snapshot", "object"));
        case "state.hash":
            return stateHash();
        default:
            throw new NovaError("NV-CTL-0001", `unknown script ctl method '${method}'`);
    }
}

(globalThis as unknown as { __nova: Record<string, unknown> }).__nova ??= {};
(globalThis as unknown as { __nova: Record<string, unknown> }).__nova["ctl"] = ctl;
