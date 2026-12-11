// Fixed, hardware-independent graphics quality presets (ADR 0044).
//
//   const renderer = new Renderer();
//   applyQuality(renderer, "high", scene);   // or "low" | "medium" | "ultra"; auto is a stable alias for high
//
// A game offers the four presets in its settings menu and keeps the player's choice with `save`. `preset=<name>` on the command line and
// nova.json "render": { "preset": "..." } selects one for a run; without either, "auto" consistently means "high".
import { renderConfig } from "./app";
import { NovaError } from "./errors";
import { rayTracingSupported } from "./gpu";
import type { Renderer } from "./render/renderer";
import type { Object3D } from "./scene/object3d";

/** The four fixed quality tiers. A tier never changes based on detected hardware. */
export type QualityPreset = "low" | "medium" | "high" | "ultra";

/** What a preset sets. All of it is ordinary renderer settings; a game may change any of them after {@link applyQuality}. */
export interface QualitySettings {
    /** Dynamic-resolution floor; fixed at 1 for every preset. */
    minRenderScale: number;
    /** Reserved for compatibility; quality presets always use 0 (no FPS-driven resolution scaling). */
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

/** The fixed preset table. Presets disable budget-driven scaling; output scale/upscaler policy is configured separately. */
export const qualityPresets: Readonly<Record<QualityPreset, Readonly<QualitySettings>>> = {
    low: {
        minRenderScale: 1, frameBudgetMs: 0, shadowMapSize: 1024, shadowDistance: 60, aoSlices: 0, aoSteps: 4,
        giCascades: 1, giCounts: [16, 8, 16], giRays: 32, ssrSteps: 0, rayTracing: false,
    },
    medium: {
        minRenderScale: 1, frameBudgetMs: 0, shadowMapSize: 2048, shadowDistance: 100, aoSlices: 1, aoSteps: 6,
        giCascades: 2, giCounts: [20, 10, 20], giRays: 48, ssrSteps: 24, rayTracing: false,
    },
    high: {
        minRenderScale: 1, frameBudgetMs: 0, shadowMapSize: 2048, shadowDistance: 150, aoSlices: 2, aoSteps: 8,
        giCascades: 3, giCounts: [24, 12, 24], giRays: 64, ssrSteps: 48, rayTracing: true,
    },
    ultra: {
        minRenderScale: 1, frameBudgetMs: 0, shadowMapSize: 4096, shadowDistance: 250, aoSlices: 3, aoSteps: 12,
        giCascades: 3, giCounts: [32, 16, 32], giRays: 96, ssrSteps: 96, rayTracing: true,
    },
};

/** Stable default tier result. The reason is retained for API compatibility. */
export interface QualityDetection {
    preset: QualityPreset;
    /** Why the stable default tier was selected. */
    reason: string;
}

/**
 * Returns the stable default tier. Hardware capabilities are reported separately and never choose or lower a quality tier.
 * @deprecated Kept for source compatibility; use explicit capability queries instead of detecting a tier.
 */
export function detectQuality(): QualityDetection {
    return { preset: "high", reason: "stable default; hardware does not select or lower the quality tier" };
}

/**
 * Applies a fixed preset to a renderer (and, when `scene` is given, to the shadow settings of its sun lights). `"auto"` uses a configured
 * preset when present, otherwise the stable `"high"` tier. It does not select a render mode or trade resolution for frame time.
 */
export function applyQuality(renderer: Renderer, preset: QualityPreset | "auto" = "auto", scene?: Object3D): QualityPreset {
    let name: QualityPreset;
    if (preset === "auto") {
        const forced = renderConfig.preset;
        name = forced in qualityPresets ? forced as QualityPreset : "high";
    } else {
        name = preset;
    }
    const q = qualityPresets[name];
    if (q.rayTracing && !rayTracingSupported()) {
        throw new NovaError("NV-RENDER-0001", `quality preset ${name} requires DXR 1.1 ray tracing; Nova will not silently lower the preset (run nova doctor)`);
    }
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
