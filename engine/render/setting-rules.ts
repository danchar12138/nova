// Pure data and checks shared by the runtime, nova check, api and package. No project imports or GPU initialization.
const flag = { type: "boolean" } as const;
const float = { type: "float32" } as const;
const positive = { ...float, positive: true } as const;
const nonnegative = { ...float, min: 0 } as const;
const integer = (min: number, max = 0xffffffff, multiple = 1) => ({ type: "integer" as const, min, max, multiple });
/** @internal Maximum raster paths per shaded surface in one resolve dispatch. */
export const reflectionSampleRule = integer(1, 64);
/** @internal Zero disables the luminance limit. Reject positive values which would silently disable it. */
export const raySampleLimitRule = { ...nonnegative, minNonzero: 2 ** -126 };
const streaming = {
    enabled: flag, backend: { choices: ["auto", "cpu", "directstorage"] },
    maxLoadsPerFrame: integer(0), maxPending: integer(0), maxUploadsPerFrame: integer(0), evictAfterFrames: integer(0),
} as const;
/** @internal Defaults used to evaluate omitted GI project fields. */
export const probeDefaults = { counts: [24, 12, 24] as [number, number, number], cascades: 3, raysPerProbe: 64, tracedRaysPerProbe: 32,
    spacing: 3, cascadeScale: 4 } as const;
/** @internal Visibility atlas border-inclusive tile size. */
export const visibilityTile = 14;
const rays = integer(1, 65535 * 32);
/** Executable render-group fields shared by project checks, runtime application and API discovery.
 * @example renderGroups.gi.raysPerProbe
 */
export const renderGroups = {
    ao: { enabled: flag, radius: positive, intensity: nonnegative, falloff: { ...nonnegative, max: 1 }, slices: integer(1, 4), steps: integer(2, 16) },
    ssr: { enabled: flag, source: { choices: ["previous", "current"] }, maxDistance: positive, maxSteps: integer(8, 128), samples: integer(1, 4) },
    reference: { maxBounces: integer(0, Math.floor(0xfffffffe / 3)), maxRadiance: nonnegative },
    gi: { enabled: flag, cascades: integer(1, 3), spacing: positive, cascadeScale: positive,
        counts: { ...integer(1), length: 3 }, raysPerProbe: rays, tracedRaysPerProbe: rays,
        hysteresis: { ...nonnegative, max: 1 }, normalBias: float, viewBias: float },
    restir: { enabled: flag, candidates: integer(1), cellSize: positive, lightsPerCell: integer(1), spatialRadius: nonnegative,
        maxHistory: nonnegative, emissiveMeshes: flag, emissiveRange: nonnegative },
    virtualGeometry: { ...streaming, errorPixels: nonnegative, poolMB: nonnegative, blocking: flag, occlusionCulling: flag },
    virtualTextures: { ...streaming, poolMB: positive, maxTextures: integer(1, 2048), pageTableMillions: positive,
        anisotropy: integer(1, 8), lodBias: float, feedbackStep: { choices: [1, 2, 4, 8] } },
} as const;
/** Names of engine-owned render setting groups. */
export type RenderGroup = keyof typeof renderGroups;
type Rule = { choices: readonly (number | string)[] } | { type: "boolean" | "float32" | "integer";
    min?: number; minNonzero?: number; max?: number; multiple?: number; length?: number; positive?: boolean };
/** Returns the local contract failure for one setting, or undefined when the value is valid.
 * @example settingError({ type: "integer", min: 1 }, 0)
 */
export function settingError(rule: Rule, value: unknown): string | undefined {
    if ("choices" in rule) return rule.choices.includes(value as number | string) ? undefined : `expects ${rule.choices.join(" | ")}`;
    if (rule.type === "boolean") return typeof value === "boolean" ? undefined : "expects boolean";
    const valid = (n: unknown) => typeof n === "number" &&
        (rule.type === "integer" ? Number.isInteger(n) : Number.isFinite(Math.fround(n))) &&
        (!rule.positive || Math.fround(n) > 0) && (rule.min === undefined || n >= rule.min) &&
        (rule.minNonzero === undefined || n === 0 || Math.fround(n) >= rule.minNonzero) &&
        (rule.max === undefined || n <= rule.max) && (!rule.multiple || n % rule.multiple === 0);
    if (rule.length ? Array.isArray(value) && value.length === rule.length && Array.from(value).every(valid) : valid(value)) return;
    return `expects ${rule.length ? rule.length + " × " : ""}${rule.positive ? "positive " : ""}${rule.type}` +
        (rule.min === undefined ? "" : ` >= ${rule.min}`) + (rule.max === undefined ? "" : ` <= ${rule.max}`) +
        (rule.minNonzero === undefined ? "" : `, nonzero >= ${rule.minNonzero}`) +
        (rule.multiple && rule.multiple !== 1 ? `, multiple of ${rule.multiple}` : "");
}

type Report = (key: string, problem: string) => void;
function checkGrid(values: Record<string, unknown>, report: Report): void {
    const counts = (values.counts ?? probeDefaults.counts) as [number, number, number];
    const cascades = (values.cascades ?? probeDefaults.cascades) as number;
    const raysPerProbe = (values.raysPerProbe ?? probeDefaults.raysPerProbe) as number;
    const tracedRaysPerProbe = (values.tracedRaysPerProbe ?? probeDefaults.tracedRaysPerProbe) as number;
    const spacing = (values.spacing ?? probeDefaults.spacing) as number;
    const cascadeScale = (values.cascadeScale ?? probeDefaults.cascadeScale) as number;
    if (tracedRaysPerProbe > raysPerProbe)
        report("tracedRaysPerProbe", `cannot exceed raysPerProbe (${raysPerProbe})`);
    const [x, y, z] = counts;
    const width = x * y * visibilityTile, height = z * cascades * visibilityTile;
    if (width > 16384 || height > 16384)
        report("counts", `with ${cascades} cascades needs a ${width}×${height} visibility atlas, maximum 16384 per axis`);
    const lastSpacing = Math.fround(spacing * cascadeScale ** (cascades - 1));
    if (!(lastSpacing > 0 && Number.isFinite(lastSpacing))) report("cascadeScale", "last cascade spacing must fit positive float32");
}

/** Checks a project group or a live settings object.
 * @example checkGroup("ao", { slices: 2 }, (key, message) => console.log(key, message));
 */
export function checkGroup(group: RenderGroup, options: unknown, report: Report, live = false): void {
    if (!options || typeof options !== "object" || Array.isArray(options)) return report("", "expects an object");
    const values = options as Record<string, unknown>, fields: Record<string, Rule> = renderGroups[group];
    let invalid = false;
    const keys = live ? Object.keys(fields) : Object.keys(values);
    for (const key of keys) {
        const error = Object.hasOwn(fields, key) ? settingError(fields[key]!, values[key]) : "is not a configurable field";
        if (error) { invalid = true; report(key, error); }
    }
    if (group === "gi" && !invalid) checkGrid(values, report);
}

/** Collects structured failures for a project group or live settings object.
 * @example groupErrors("ssr", { maxSteps: 4 })
 */
export function groupErrors(group: RenderGroup, options: unknown, live = false) {
    const issues: { key: string; message: string }[] = [];
    checkGroup(group, options, (key, message) => issues.push({ key, message }), live);
    return issues;
}

/** Validates the named render groups in a parsed nova.json document.
 * @example projectErrors({ gi: { raysPerProbe: 0 } })
 */
export function projectErrors(render: Record<string, unknown>) {
    const issues: { group: string; key: string; message: string; lookup: string }[] = [];
    const scalar = { reflectionSamples: reflectionSampleRule, raySampleLimit: raySampleLimitRule };
    for (const [group, rule] of Object.entries(scalar)) if (Object.hasOwn(render, group)) {
        const problem = settingError(rule, render[group]);
        if (problem) issues.push({ group, key: "", message: `render.${group} ${problem}`, lookup: `nova.json.render.${group}` });
    }
    for (const group of Object.keys(renderGroups) as RenderGroup[]) if (Object.hasOwn(render, group)) {
        checkGroup(group, render[group], (key, problem) => {
            const path = `render.${group}`, field = key ? `${path}.${key}` : path;
            const lookup = `nova.json.${Object.hasOwn(renderGroups[group], key) ? field : path}`;
            issues.push({ group, key, message: `${field} ${problem}. See nova api ${lookup}`, lookup });
        });
    }
    return issues;
}
