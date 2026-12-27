import type { GraphicsSnapshot, Renderer } from "./renderer";

// The native exit summary reads __novaGraphics; review and ctl eval use the first
// controls owner. Neither is necessarily the view that last presented a frame.
const host = globalThis as { __novaGraphics?: GraphicsSnapshot; __novaRenderer?: Renderer };
type SceneReader = Pick<Renderer, "sceneSnapshot">;
interface SubmittedFrame {
    readonly graphics: GraphicsSnapshot;
    readonly scene: SceneReader;
}
let presented: SubmittedFrame | undefined;

/** @internal Latest successful presenting view, independent of the controls owner. */
export function presentedFrame(): SubmittedFrame | undefined { return presented; }

/** @internal Publish a frozen submission after graph execution. */
export function publishFrame(scene: SceneReader, graphics: GraphicsSnapshot): void {
    presented = Object.freeze({ scene, graphics });
    host.__novaGraphics = graphics;
}

/** @internal Drop only the matching submission on redraw or disposal. */
export function withdrawFrame(scene: SceneReader): void {
    if (presented?.scene !== scene) return;
    presented = undefined;
    delete host.__novaGraphics;
}

/** @internal Renderer currently bound to render.* parameters. */
export function controlsOwner(): Renderer | undefined { return host.__novaRenderer; }
/** @internal Publish the owner after successful parameter binding. */
export function registerControls(owner: Renderer): void { host.__novaRenderer = owner; }
/** @internal Unregister only the owner being disposed. */
export function releaseControls(owner: Renderer): void {
    if (host.__novaRenderer === owner) delete host.__novaRenderer;
}
