// A small slice of the browser environment so Three.js-style scripts run unmodified: window size and events, a `document` whose
// DOM calls are no-ops, and `requestAnimationFrame` driven by nova's frame loop. Installed when "nova" is first imported; it only
// fills in names that do not exist yet. Anything else a browser provides (fetch, canvas 2D, WebGL) is not available.
import { display, onDisplayResize, onFrame, time } from "./app";

/* eslint-disable no-var */
declare global {
    /** Browser names that Three.js-style scripts use; see the notes at the top of this file. */
    var window: typeof globalThis;
    var innerWidth: number;
    var innerHeight: number;
    var devicePixelRatio: number;
    function addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
    function removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
    function requestAnimationFrame(callback: (timeMs: number) => void): number;
    function cancelAnimationFrame(id: number): void;
    var document: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        body: any; documentElement: any; createElement(tag: string): any; createElementNS(ns: string, tag: string): any;
        addEventListener(type: string, listener: (event: unknown) => void): void; removeEventListener(type: string, listener: (event: unknown) => void): void;
        getElementById(id: string): any;
    };
}

type FrameCallback = (timeMs: number) => void;
const queue: Array<{ id: number; callback: FrameCallback }> = [];
let nextId = 1;
let started = false;

function ensureLoop(): void {
    if (started) return;
    started = true;
    onFrame(() => {
        const batch = queue.splice(0, queue.length);
        for (const item of batch) item.callback(time.elapsed * 1000);
    });
}

const config = display;
const g = globalThis as Record<string, unknown>;
const noop = (): void => {};
const element = (): Record<string, unknown> => ({
    style: {}, appendChild: noop, removeChild: noop, addEventListener: noop, removeEventListener: noop, setAttribute: noop, remove: noop,
    getContext: () => null, width: config?.width ?? 1280, height: config?.height ?? 720, children: [],
});

if (g.requestAnimationFrame === undefined) {
    g.requestAnimationFrame = (callback: FrameCallback): number => {
        ensureLoop();
        const id = nextId++;
        queue.push({ id, callback });
        return id;
    };
    g.cancelAnimationFrame = (id: number): void => {
        const i = queue.findIndex((q) => q.id === id);
        if (i >= 0) queue.splice(i, 1);
    };
}
if (g.window === undefined) {
    g.window = globalThis;
    Object.defineProperties(g, {
        innerWidth: { configurable: true, get: () => display.width },
        innerHeight: { configurable: true, get: () => display.height },
    });
    g.devicePixelRatio = 1;
    type Listener = (event: unknown) => void;
    const resize = new Set<Listener>();
    g.addEventListener = (type: string, listener: Listener) => { if (type === "resize") resize.add(listener); };
    g.removeEventListener = (type: string, listener: Listener) => { if (type === "resize") resize.delete(listener); };
    onDisplayResize(() => {
        for (const listener of [...resize]) listener.call(g, { type: "resize", target: g });
    });
}
if (g.document === undefined) {
    g.document = { body: element(), documentElement: element(), createElement: element, createElementNS: element, addEventListener: noop, removeEventListener: noop, getElementById: () => null };
}
if (g.performance === undefined) g.performance = { now: () => time.elapsed * 1000 };
export {};
