// Errors the script library raises itself. They carry a `code` property (run `nova docs NV-...`), and their stack starts at
// the caller's line instead of inside the library.

/**
 * An error raised by the nova library. `code` is an error code from the engine registry (for example `NV-HANDLE-0001`).
 *
 * @example
 * throw new NovaError("NV-HANDLE-0001", "the buffer was used after dispose()");   // message: "NV-HANDLE-0001: ..."
 */
export class NovaError extends Error {
    readonly code: string;
    /** The prelude's stack formatter skips library frames for errors with this flag. */
    readonly userFrames = true;

    constructor(code: string, message: string) {
        super(`${code}: ${message}`);
        this.name = "NovaError";
        this.code = code;
    }
}

/**
 * Returns "file:line:col" of the first stack frame outside the nova library: where user code made the call.
 *
 * @example
 * const where = callerLocation();   // "src/main.ts:12:5": the line of user code that made the call
 */
export function callerLocation(): string {
    const holder = new NovaError("NV-SCRIPT-0003", "location probe");
    const lines = String(holder.stack ?? "").split("\n").slice(1);
    for (const line of lines) {
        const open = line.lastIndexOf("(");
        const where = open >= 0 ? line.slice(open + 1, line.lastIndexOf(")")) : line.replace(/^\s*at\s+/, "");
        if (where) return where;
    }
    return "unknown location";
}
