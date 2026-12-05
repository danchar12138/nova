// The built-in post processing effects (PLAN 12.10 P7-6) and the function that puts them in a renderer's stacks.
import type { PostStack } from "../post";
import { Bloom } from "./bloom";
import { ChromaticAberration } from "./chromatic";
import { ColorGrade } from "./colorgrade";
import { DepthOfField } from "./dof";
import { FilmGrain } from "./grain";
import { LensFlare } from "./lensflare";
import { MotionBlur } from "./motionblur";
import { Vignette } from "./vignette";

export { Bloom } from "./bloom";
export { ChromaticAberration } from "./chromatic";
export { ColorGrade } from "./colorgrade";
export { DepthOfField } from "./dof";
export { FilmGrain } from "./grain";
export { LensFlare } from "./lensflare";
export { MotionBlur } from "./motionblur";
export { Vignette } from "./vignette";
export { parseCube, parseOcio, applyColorChain, shaperEncode, shaperDecode } from "./grading";
export type { ColorOp, CubeLut, OcioChain } from "./grading";

/**
 * Adds the built-in effects to `renderer.post`, all disabled, in this order: "motion-blur", "depth-of-field", "bloom", "lens-flare",
 * "chromatic-aberration", "vignette", "film-grain", "color-grade". The renderer calls it once in its constructor. Enable one with
 * `renderer.post.get("bloom")!.enabled = true`, remove one with `renderer.post.remove("bloom")`, put your own in its place with
 * `renderer.post.replace("bloom", myBloom)` (see docs/architecture/post.md).
 *
 * @example
 * ```ts
 * const post = new PostStack();
 * installDefaultPostEffects({ post });
 * post.get("film-grain")!.enabled = true;
 * ```
 */
export function installDefaultPostEffects(renderer: { readonly post: PostStack }): void {
    const stack = renderer.post;
    const defaults = [new MotionBlur(), new DepthOfField(), new Bloom(), new LensFlare(), new ChromaticAberration(), new Vignette(), new FilmGrain(), new ColorGrade()];
    for (const effect of defaults) {
        effect.enabled = false;
        // A project that already registered an effect of the same name keeps its own.
        if (stack.get(effect.name)) effect.dispose();
        else stack.add(effect);
    }
}
