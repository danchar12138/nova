import { renderConfig } from "../app";
import { NovaError } from "../errors";
import { groupErrors, renderGroups, type RenderGroup } from "./setting-rules";

/** @internal The named-group declaration is the executable source for project and runtime settings. */
export function applyRenderSettings(group: RenderGroup, target: object): void;
/** @internal Native project fields are explicit because they are not a named render group. */
export function applyRenderSettings(group: "", target: object, ...keys: string[]): void;
export function applyRenderSettings(group: string, target: object, ...keys: string[]): void {
    if (!group) {
        // Native project fields have already been checked. Use the public setters for conversions
        // and capability checks. Never assign unrelated project data from the open render section.
        for (const key of keys) if (Object.hasOwn(renderConfig.extra, key))
            (target as Record<string, unknown>)[key] = renderConfig.extra[key];
        return;
    }
    const options = renderConfig.extra[group];
    if (options === undefined) return;
    const issues = groupErrors(group as RenderGroup, options);
    if (issues.length) {
        const issue = issues[0]!;
        const path = issue.key ? `render.${group}.${issue.key}` : `render.${group}`;
        throw new NovaError("NV-RENDER-0001", `${path} ${issue.message}. See nova api nova.json.${path}`);
    }
    Object.assign(target, options);
}

/** @internal Re-check public settings after a project or model changes them at runtime. */
export function validateRenderSettings(group: RenderGroup, target: object): void {
    const issue = groupErrors(group, target, true)[0];
    if (!issue) return;
    const path = issue.key ? `render.${group}.${issue.key}` : `render.${group}`;
    throw new NovaError("NV-RENDER-0001", `${path} ${issue.message}. See nova api nova.json.${path}`);
}

/** @internal Both streaming systems accept the same explicit backends. Only auto authorizes a hardware choice. */
export function pageBackend(group: string, value: unknown) {
    if (value === "cpu" || value === "auto" || value === "directstorage") return value;
    throw new NovaError("NV-RENDER-0001", `render.${group}.backend expects auto, cpu or directstorage. See nova api nova.json.render.${group}.backend`);
}
