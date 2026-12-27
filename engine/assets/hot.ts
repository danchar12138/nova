// Asset hot reload: when a texture, glTF model or sound file that the running game loaded changes on disk, it is loaded again and swapped in place, so the
// handles the game holds (the `Texture`, the `GLTF` and its scene `Group`, the `Sound` and the `Material`s) stay valid. The engine watches the project folder and
// calls `assetsChanged` (through `__nova.assetsChanged`) with the changed files once the writer has finished; `reloadAsset(path)` does the same by hand.
//
//   const albedo = new TextureLoader().load("textures/brick.png");   // edit and save brick.png: the pixels change within a fraction of a second
//   const model = new GLTFLoader().load("models/tree.glb", ...);     // re-export tree.glb: meshes and materials change, `model.scene` stays in your scene
//   onAssetReload((e) => console.log(e.kind, e.path, e.ok));         // optional: react to reloads
import { liveMaterials, type Material } from "../scene/material";
import { Color, Vector2 } from "../math";

/** What changed: a "texture", a glTF "model" or an "audio" clip. */
export type AssetKind = "texture" | "model" | "audio";

/** Result of one reload, for `onAssetReload`. */
export interface AssetReloadEvent {
    kind: AssetKind;
    /** The path the game loaded the asset from. */
    path: string;
    /** False when the new file could not be loaded (half written, broken); the old content stays and a later save tries again. */
    ok: boolean;
    error?: string;
}

interface Tracked {
    kind: AssetKind;
    path: string;
    files: Set<string>;
    owner: WeakRef<object>;
    reload: (owner: object) => void;
}

const tracked: Tracked[] = [];
const listeners = new Set<(event: AssetReloadEvent) => void>();
const retries = new Map<string, number>();

const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

/**
 * Engine internal: registers an asset that was loaded from `path` (and the extra files it depends on, `deps`) so that a change of any of those files calls
 * `reload(owner)`. The registry only holds the owner weakly. Use the returned function to replace dependencies after a successful reload.
 *
 * @example
 * const t = new Texture();
 * trackAsset("texture", "textures/a.png", [], t, (tex) => { tex.needsUpdate = true; });
 */
export function trackAsset<T extends object>(kind: AssetKind, path: string, deps: string[], owner: T, reload: (owner: T) => void): (files: readonly string[]) => void {
    if (tracked.length > 512) {
        for (let i = tracked.length - 1; i >= 0; i--) if (!tracked[i]!.owner.deref()) tracked.splice(i, 1);
    }
    const entry = { kind, path, files: new Set([path, ...deps].map(normalize)), owner: new WeakRef(owner), reload: reload as (owner: object) => void };
    tracked.push(entry);
    return files => { entry.files = new Set([path, ...files].map(normalize)); };
}

/**
 * Get notified on texture, model or sound reload (资源热重载通知), including failures.
 *
 * @example
 * const off = onAssetReload((e) => console.log(`${e.kind} ${e.path}: ${e.ok ? "reloaded" : e.error}`));
 * off();
 * @returns a function that unsubscribes
 */
export function onAssetReload(callback: (event: AssetReloadEvent) => void): () => void {
    listeners.add(callback);
    return () => void listeners.delete(callback);
}

/**
 * Reloads every loaded asset that was read from `path` (or `"*"` for all of them), in place. The engine calls this itself when a file changes on disk;
 * call it by hand after writing a file from the game, or in a test.
 *
 * @effect 成功重载修改过的音效后，正在播放的声音会播完旧版本，下次播放才听到新版本。After a sound reloads successfully, current playback finishes with the old audio and the next play uses the new audio.
 * @example
 * writeFile(".nova/test/tone.wav", newBytes);
 * reloadAsset(".nova/test/tone.wav");   // the Sound loaded from it now has the new samples
 * @returns the reloads that ran (one per asset)
 */
export function reloadAsset(path: string): AssetReloadEvent[] {
    const all = path === "*";
    const key = normalize(path);
    const events: AssetReloadEvent[] = [];
    for (let i = tracked.length - 1; i >= 0; i--) {
        const t = tracked[i]!;
        const owner = t.owner.deref();
        if (!owner) { tracked.splice(i, 1); continue; }
        if (!all && !t.files.has(key)) continue;
        const event: AssetReloadEvent = { kind: t.kind, path: t.path, ok: true };
        try {
            t.reload(owner);
        } catch (e) {
            event.ok = false;
            event.error = e instanceof Error ? e.message : String(e);
        }
        events.push(event);
    }
    events.reverse();
    for (const e of events) {
        if (e.ok) console.info(`[assets] reloaded ${e.kind} ${e.path}`);
        else console.warn(`[assets] could not reload ${e.kind} ${e.path}: ${e.error} (the old content stays; save again to retry)`);
        for (const l of [...listeners]) l(e);
    }
    return events;
}

/**
 * Engine internal: called with the JSON list of changed project files. Files that are still being written fail to load; those are tried again a few times.
 *
 * @example
 * assetsChanged(JSON.stringify(["textures/brick.png"]));
 */
export function assetsChanged(json: string): void {
    for (const path of JSON.parse(json) as string[]) {
        const events = reloadAsset(path);
        const failed = events.some((e) => !e.ok);
        const tries = retries.get(path) ?? 0;
        if (failed && tries < 5) {
            retries.set(path, tries + 1);
            setTimeout(() => assetsChanged(JSON.stringify([path])), 300);
        } else {
            retries.delete(path);
        }
    }
}

// The engine's file watcher calls this hook (host.cpp, `__nova.assetsChanged`).
((globalThis as unknown as { __nova?: Record<string, unknown> }).__nova ??= {}).assetsChanged = assetsChanged;

/**
 * Engine internal: the materials that use `texture` get a new version, so the renderer packs their texture slots again (the texture's GPU copy is new).
 *
 * @example
 * touchMaterialsUsing(texture);
 */
export function touchMaterialsUsing(texture: object): void {
    for (const m of liveMaterials()) {
        for (const v of Object.values(m)) {
            if (v === texture) { m.needsUpdate = true; break; }
        }
    }
}

/**
 * Engine internal: copies the parameters of `src` into `dst` (same class) so references to `dst` stay valid.
 *
 * @example
 * copyMaterialInto(oldMaterial, newMaterial);
 */
export function copyMaterialInto(dst: Material, src: Material): void {
    const d = dst as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(src)) {
        if (k === "id" || k === "isMaterial" || k === "version") continue;
        const cur = d[k];
        if ((v instanceof Color && cur instanceof Color) || (v instanceof Vector2 && cur instanceof Vector2)) cur.copy(v as never);
        else d[k] = v;
    }
    dst.needsUpdate = true;
}
