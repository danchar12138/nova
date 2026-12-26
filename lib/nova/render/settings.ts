import { renderConfig } from "../app";
import { NovaError } from "../errors";

/** @internal The actual write list also drives API discovery. Only claim keys inside the named group. */
export function applyRenderSettings<T extends object>(group: string, target: T, ...keys: (keyof T & string)[]): void {
    if (!group) {
        // Native project fields have already been checked. Use the public setters for conversions
        // and capability checks. Never assign unrelated project data from the open render section.
        for (const key of keys) if (Object.hasOwn(renderConfig.extra, key))
            target[key] = renderConfig.extra[key] as T[typeof key];
        return;
    }
    const options = renderConfig.extra[group];
    if (options === undefined) return;
    const path = `render.${group}`;
    const fail = (message: string): never => {
        throw new NovaError("NV-RENDER-0001", `${message}. See nova api nova.json.${path}`);
    };
    if (!options || typeof options !== "object" || Array.isArray(options)) return fail(`${path} must be an object`);
    for (const [key, value] of Object.entries(options)) {
        const field = keys.find(k => k === key);
        if (!field) return fail(`unknown ${path}.${key}`);
        const current = target[field];
        if (Array.isArray(current)) {
            if (!Array.isArray(value) || value.length !== current.length || !value.every(Number.isFinite))
                return fail(`${path}.${key} needs ${current.length} finite numbers`);
        } else if (typeof value !== typeof current || (typeof value === "number" && !Number.isFinite(value))) {
            return fail(`${path}.${key} expects ${typeof current}`);
        }
    }
    Object.assign(target, options);
}

/** @internal Both streaming systems accept the same explicit backends. Only auto authorizes a hardware choice. */
export function pageBackend(group: string, value: unknown) {
    if (value === "cpu" || value === "auto" || value === "directstorage") return value;
    throw new NovaError("NV-RENDER-0001", `render.${group}.backend expects auto, cpu or directstorage. See nova api nova.json.render.${group}.backend`);
}
