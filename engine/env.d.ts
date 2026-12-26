// Ambient declarations for the globals nova's script runtime provides (V8 has no browser or Node APIs of its own).

interface ImportMeta {
    /** Hot reload hooks; always present in Debug and Dev builds. */
    readonly hot?: {
        /** Data that survives a hot reload: store whatever the next version of the script should find. */
        data: Record<string, unknown>;
        /** Runs when this version of the script is about to be replaced. */
        dispose(callback: (data: Record<string, unknown>) => void): void;
        accept(callback?: () => void): void;
    };
}

declare const console: {
    log(...args: unknown[]): void;
    info(...args: unknown[]): void;
    debug(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
    trace(...args: unknown[]): void;
    assert(condition: unknown, ...args: unknown[]): void;
    count(label?: string): void;
    time(label?: string): void;
    timeEnd(label?: string): void;
    dir(value: unknown): void;
    table(value: unknown): void;
    group(...args: unknown[]): void;
    groupEnd(): void;
};

declare function setTimeout(callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]): number;
declare function setInterval(callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]): number;
declare function clearTimeout(id: number | undefined): void;
declare function clearInterval(id: number | undefined): void;
declare function queueMicrotask(callback: () => void): void;

declare const performance: {
    /** Milliseconds since the process started. */
    now(): number;
    /** Unix time in milliseconds when the process started. */
    readonly timeOrigin: number;
};

/** Present in Debug and Dev builds when the engine runs with leak tests (`nova test`). */
declare function gc(): void;

declare function structuredClone<T>(value: T): T;

declare class TextEncoder {
    readonly encoding: "utf-8";
    encode(text?: string): Uint8Array;
}

declare class TextDecoder {
    constructor(label?: "utf-8" | "utf8");
    readonly encoding: "utf-8";
    decode(bytes?: ArrayBuffer | ArrayBufferView): string;
}
