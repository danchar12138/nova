// nova/fs: sandboxed file access. Paths are relative to the project directory (or absolute inside it, or inside the
// engine library). Reads are limited to those roots; writes only go under `.nova/` and `saves/`.
import { native } from "nova-native";

/**
 * Reads a whole file.
 *
 * @example
 * const bytes = readFile("data/level.bin");   // ArrayBuffer
 * const floats = new Float32Array(bytes);
 */
export function readFile(path: string): ArrayBuffer {
    return native.fsRead(path);
}

/**
 * Reads a UTF-8 text file.
 *
 * @example
 * const text = readText("data/dialog.txt");
 */
export function readText(path: string): string {
    return new TextDecoder().decode(native.fsRead(path));
}

/**
 * Reads and parses a JSON file.
 *
 * @example
 * const config = readJson<{ speed: number }>("data/config.json");
 */
export function readJson<T = unknown>(path: string): T {
    return JSON.parse(readText(path)) as T;
}

/** True when the file or directory exists. */
export function exists(path: string): boolean {
    return native.fsExists(path);
}

/** Writes a file (strings are UTF-8) under `.nova/` or `saves/`. Directories are created. */
export function writeFile(path: string, data: string | ArrayBuffer | ArrayBufferView): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    native.fsWrite(path, bytes);
}

/** Names of the entries in a directory; sub-directories end with "/". */
export function list(path: string): string[] {
    return native.fsList(path);
}
