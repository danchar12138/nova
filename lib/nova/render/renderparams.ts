// Renderer settings as ctl parameters (PLAN 4.1 / 8.3): `nova ctl set render.mode=pt`, `render.debug=normal`, `param.list`.
import { onFrame } from "../app";
import { param, type ParamOptions } from "../debug";

// Param identities survive renderer replacement in this VM, unlike genuine hot reloads.
// Never apply a disposed renderer's readings to an unrelated renderer in the same VM.
const detached = new WeakSet<object>();

/** One renderer setting exposed as a parameter: how to read it, how to apply a value, and its limits. */
export interface RenderParamBinding {
    /** Parameter name, for example "render.mode". */
    name: string;
    /** Reads the live value from the renderer (without creating anything lazily). */
    get: () => number | boolean | string;
    /** Applies a value that passed the parameter's type and range check; may throw to refuse it. */
    set: (value: never) => void;
    options?: ParamOptions;
}

/**
 * Registers `bindings` as parameters and keeps them in step with the renderer: a `param.set` calls `set`, and a change made by script code
 * (`renderer.mode = "pt"`) shows up in `param.list` one frame later. Nothing changes while no parameter is set.
 *
 * @example
 * const stop = registerRenderParams([{ name: "render.exposure", get: () => renderer.toneMappingExposure, set: (v: number) => { renderer.toneMappingExposure = v; } }]);
 * stop();   // when the renderer is disposed
 * @returns a function that stops the synchronisation and detaches the bindings.
 */
export function registerRenderParams(bindings: readonly RenderParamBinding[]): () => void {
    const entries = bindings.map((binding) => {
        const p = param(binding.name, binding.get(), binding.options);
        if (detached.delete(p) && p.value !== binding.get()) p.assign(binding.get());
        const off = p.onChange((v) => binding.set(v as never));
        return { binding, p, off };
    });
    // A value restored by a hot reload differs from the renderer's startup value: apply it once.
    for (const { binding, p } of entries) {
        if (p.value === binding.get()) continue;
        try { binding.set(p.value as never); } catch { /* the saved value is no longer valid; the next sync overwrites it */ }
    }
    const stopSync = onFrame(() => {
        for (const { binding, p } of entries) {
            const live = binding.get();
            if (p.value === live) continue;
            try { p.assign(live); } catch { /* outside the parameter's limits: keep the old reading */ }
        }
    });
    return () => {
        stopSync();
        for (const { p, off } of entries) { off(); detached.add(p); }
    };
}
