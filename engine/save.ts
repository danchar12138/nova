// Save games: named slots stored as JSON under `saves/` in the project, with a format version, migrations
// from older versions, and a checksum that catches truncated or edited files.
//
//   const saves = new SaveGames({ version: 2, migrations: { 1: (d) => ({ ...d, gold: 0 }) } });   // 1 -> 2 adds `gold`
//   saves.write("slot1", { level: 3, position: [1, 0, 2], hp: 80 });
//   const game = saves.read<GameState>("slot1");            // null when there is no such slot; throws NV-SAVE-0001 when damaged
//
// The files are plain text: open them to see or edit the state while developing (an edited file fails the checksum unless you
// delete the "checksum" member).

import { native } from "nova-native";
import { NovaError } from "./errors";
import * as fs from "./fs";

/** Options of `SaveGames`: data version, migrations between versions and the save directory. */
export interface SaveOptions {
    /** Current version of your save data (default 1). */
    version?: number;
    /** `migrations[n]` converts data of version n to version n + 1. */
    migrations?: Record<number, (data: any) => any>;
    /** Directory under the project (default "saves"). Writes are only allowed under `saves/` and `.nova/`. */
    directory?: string;
}

interface SaveFile {
    format: 1;
    version: number;
    checksum?: string;
    data: unknown;
}

function checksum(text: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
}

/** Save slots on disk (JSON with a version number and checksum); old versions are migrated on load.
 * Slot names must be nonempty and contain only ASCII letters, digits, `_`, `-` or `.`. Paths are not accepted.
 * @example const saves = new SaveGames();
 */
export class SaveGames {
    private readonly version: number;
    private readonly migrations: Record<number, (data: any) => any>;
    private readonly directory: string;

    constructor(options: SaveOptions = {}) {
        this.version = options.version ?? 1;
        this.migrations = options.migrations ?? {};
        this.directory = options.directory ?? "saves";
    }

    private path(slot: string): string {
        if (!/^[A-Za-z0-9_.-]+$/.test(slot)) throw new NovaError("NV-SAVE-0001", `save slot '${slot}': use letters, digits, '_', '-' and '.' only`);
        return `${this.directory}/${slot}.json`;
    }

    /** Store a JSON-serialisable checkpoint (保存进度、存档) in a named slot. See {@link SaveGames} for permitted slot names and {@link SaveGames.read} for retrieval. */
    write(slot: string, data: unknown): void {
        const body = JSON.stringify(data);
        const file = `{"format":1,"version":${this.version},"checksum":"${checksum(body)}","data":${body}}`;
        native.fsWrite(this.path(slot), new TextEncoder().encode(file));
    }

    /** True when the save slot exists (检查存档), even if its contents are invalid. */
    has(slot: string): boolean { return fs.exists(this.path(slot)); }

    /** List save slot names (已有存档、档位) by JSON filename, without validating contents. */
    slots(): string[] {
        if (!fs.exists(this.directory)) return [];
        return fs.list(this.directory).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
    }

    /** Reads a slot (migrating old versions); null when it does not exist. Throws NV-SAVE-0001 when the file is damaged or newer than this game. */
    read<T = unknown>(slot: string): T | null {
        const path = this.path(slot);
        if (!fs.exists(path)) return null;
        const text = fs.readText(path);
        let file: SaveFile;
        try { file = JSON.parse(text) as SaveFile; } catch { throw new NovaError("NV-SAVE-0001", `save '${slot}' is not valid JSON (truncated?)`); }
        if (file.format !== 1 || typeof file.version !== "number" || !("data" in file)) throw new NovaError("NV-SAVE-0001", `save '${slot}' has an unknown layout`);
        if (file.checksum !== undefined && file.checksum !== checksum(JSON.stringify(file.data))) {
            throw new NovaError("NV-SAVE-0001", `save '${slot}' fails its checksum: the file was damaged or edited (delete the "checksum" member to accept an edit)`);
        }
        if (file.version > this.version) throw new NovaError("NV-SAVE-0001", `save '${slot}' is version ${file.version}, this game only knows up to ${this.version}`);
        let data = file.data;
        for (let v = file.version; v < this.version; v++) {
            const step = this.migrations[v];
            if (!step) throw new NovaError("NV-SAVE-0001", `save '${slot}': no migration from version ${v} to ${v + 1}`);
            data = step(data);
        }
        return data as T;
    }
}
