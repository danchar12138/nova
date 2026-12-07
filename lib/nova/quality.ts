// Graphics quality presets and the choice of a preset from the graphics card (PLAN P14).
//
//   const renderer = new Renderer();
//   applyQuality(renderer, "auto", scene);   // or "low" | "medium" | "high" | "ultra"; "auto" asks detectQuality()
//
// A game offers the four presets in its settings menu and keeps the player's choice with `save`. `preset=<name>` on the command line and
// nova.json "render": { "preset": "..." } select one for a run; without either, the game's own choice ("auto" by default) applies.
//
// Best by default: a project whose nova.json says `"render": { "mode": "auto", "upscaler": "auto" }` (what `nova new` writes) lets the engine
// pick the best upscaler (DLSS on RTX, FSR elsewhere) and lets applyQuality pick the render mode: hybrid ray tracing for `high` and `ultra`
// on a GPU with DXR 1.1, the raster pipeline otherwise. An explicit `mode=` (command line or nova.json) always wins.
import { renderConfig } from "./app";
import { rayTracingSupported } from "./gpu";
import type { Renderer } from "./render/renderer";
import type { Object3D } from "./scene/object3d";

/** The four presets, from the weakest hardware to the strongest. */
export type QualityPreset = "low" | "medium" | "high" | "ultra";

/** What a preset sets. All of it is ordinary renderer settings; a game may change any of them after {@link applyQuality}. */
export interface QualitySettings {
    /** Lowest fraction of the output resolution dynamic resolution may choose (0.25 to 1). */
    minRenderScale: number;
    /** GPU frame time the renderer holds by trading resolution (milliseconds, 0 = fixed resolution). */
    frameBudgetMs: number;
    /** Resolution of each sun shadow cascade in texels. */
    shadowMapSize: number;
    /** Distance from the camera the sun's shadows reach, meters. */
    shadowDistance: number;
    /** Screen space ambient occlusion: slices and steps per pixel (0 slices = off). */
    aoSlices: number;
    aoSteps: number;
    /** Probe grid of the global illumination: cascades (0 = off), probes per axis and rays per probe. */
    giCascades: number;
    giCounts: [number, number, number];
    giRays: number;
    /** Screen space reflection march steps (0 = off). */
    ssrSteps: number;
    /** Ray traced shadows and reflections where the GPU can trace rays (hybrid mode and the ray traced paths of the raster mode). */
    rayTracing: boolean;
}

/** The preset table. `high` is the engine's own default. */
export const qualityPresets: Readonly<Record<QualityPreset, Readonly<QualitySettings>>> = {
    low: {
        minRenderScale: 0.5, frameBudgetMs: 1000 / 30, shadowMapSize: 1024, shadowDistance: 60, aoSlices: 0, aoSteps: 4,
        giCascades: 1, giCounts: [16, 8, 16], giRays: 32, ssrSteps: 0, rayTracing: false,
    },
    medium: {
        minRenderScale: 0.6, frameBudgetMs: 1000 / 60, shadowMapSize: 2048, shadowDistance: 100, aoSlices: 1, aoSteps: 6,
        giCascades: 2, giCounts: [20, 10, 20], giRays: 48, ssrSteps: 24, rayTracing: false,
    },
    high: {
        minRenderScale: 0.67, frameBudgetMs: 1000 / 60, shadowMapSize: 2048, shadowDistance: 150, aoSlices: 2, aoSteps: 8,
        giCascades: 3, giCounts: [24, 12, 24], giRays: 64, ssrSteps: 48, rayTracing: true,
    },
    ultra: {
        minRenderScale: 0.8, frameBudgetMs: 0, shadowMapSize: 4096, shadowDistance: 250, aoSlices: 3, aoSteps: 12,
        giCascades: 3, giCounts: [32, 16, 32], giRays: 96, ssrSteps: 96, rayTracing: true,
    },
};

/** The result of {@link detectQuality}. */
export interface QualityDetection {
    preset: QualityPreset;
    /** Why: the adapter and the rule that decided. */
    reason: string;
}

// Cards that are slow for their memory size or have no useful ray tracing: matched on the adapter name (case-insensitive).
const WEAK_NAMES = /\b(GT ?[0-9]{3,4}|GTX ?(6|7|9|10)[0-9]{2}|MX ?[0-9]{3}|HD Graphics|UHD Graphics|Iris|Vega [0-9]{1,2}\b|Radeon\(TM\) Graphics|Radeon Graphics|Microsoft Basic|WARP)/i;

/**
 * Chooses a preset for the graphics card the game runs on: integrated and software adapters, little video memory and known weak families
 * get `low`; below 6.5 GB or without ray tracing `medium`; 6.5 to 10 GB `high`; 10 GB or more with ray tracing `ultra`.
 */
export function detectQuality(): QualityDetection {
    const a = renderConfig.adapter;
    const vram = a.vramMB;
    const rt = rayTracingSupported();
    const label = `${a.name} (${vram} MB${a.integrated ? ", integrated" : ""}${rt ? ", ray tracing" : ""})`;
    if (a.software) return { preset: "low", reason: `${label}: software rasteriser` };
    if (a.integrated || vram < 3500) return { preset: "low", reason: `${label}: integrated or less than 3.5 GB of video memory` };
    if (WEAK_NAMES.test(a.name)) return { preset: "low", reason: `${label}: entry level graphics family` };
    if (vram < 6500 || !rt) return { preset: "medium", reason: `${label}: ${!rt ? "no ray tracing" : "less than 6.5 GB of video memory"}` };
    if (vram < 10000) return { preset: "high", reason: `${label}: 6.5 to 10 GB of video memory` };
    return { preset: "ultra", reason: `${label}: 10 GB or more of video memory and ray tracing` };
}

/**
 * Applies a preset to a renderer (and, when `scene` is given, to the shadow settings of its sun lights). `"auto"` (the default) first
 * looks at `preset=` / nova.json and then at {@link detectQuality}. Returns the preset that was applied. When the project's render mode is
 * `"auto"` (nova.json `"render": { "mode": "auto" }`), it also sets {@link Renderer.mode}: `"hybrid"` if the preset uses ray tracing and the
 * GPU supports it, else `"raster"`.
 */
export function applyQuality(renderer: Renderer, preset: QualityPreset | "auto" = "auto", scene?: Object3D): QualityPreset {
    let name: QualityPreset;
    if (preset === "auto") {
        const forced = renderConfig.preset;
        name = forced in qualityPresets ? forced as QualityPreset : detectQuality().preset;
    } else {
        name = preset;
    }
    const q = qualityPresets[name];
    renderer.minRenderScale = q.minRenderScale;
    renderer.frameBudget = q.frameBudgetMs;
    renderer.ao.enabled = q.aoSlices > 0;
    if (q.aoSlices > 0) {
        renderer.ao.slices = q.aoSlices;
        renderer.ao.steps = q.aoSteps;
    }
    renderer.gi.enabled = q.giCascades > 0;
    if (q.giCascades > 0) {
        renderer.gi.cascades = q.giCascades;
        renderer.gi.counts = [...q.giCounts];
        renderer.gi.raysPerProbe = q.giRays;
    }
    renderer.ssr.enabled = q.ssrSteps > 0;
    if (q.ssrSteps > 0) renderer.ssr.maxSteps = q.ssrSteps;
    if (renderConfig.mode === "auto") renderer.mode = q.rayTracing && rayTracingSupported() ? "hybrid" : "raster";
    renderer.rayTracedShadows = q.rayTracing;
    renderer.rayTracedReflections = q.rayTracing;
    scene?.traverse((object) => {
        const light = object as unknown as { isDirectionalLight?: boolean; shadow?: { mapSize: { x: number; y: number }; distance: number } };
        if (light.isDirectionalLight && light.shadow) {
            light.shadow.mapSize.x = q.shadowMapSize;
            light.shadow.mapSize.y = q.shadowMapSize;
            light.shadow.distance = q.shadowDistance;
        }
    });
    return name;
}
