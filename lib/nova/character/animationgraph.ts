import type { Animator } from "../anim";

/** A clip name or a two-way blend of child nodes. `weight()` returns the fraction of `to` (0–1). */
export type AnimationBlend = string | { from: AnimationBlend; to: AnimationBlend; weight(): number };

/** Ordered outgoing transitions. `fade` is in seconds and defaults to 0.2. */
export interface AnimationState {
    pose: AnimationBlend;
    transitions?: readonly { to: string; when(): boolean; fade?: number }[];
}

/** Controls the locomotion blends of an animator. Use the graph in place of base `Animator.play` calls.
 * @example
 * const graph = new AnimationStateMachine(h.animator, "idle", {
 *   idle: { pose: "idle", transitions: [{ to: "move", when: () => speed > 0.1 }] },
 *   move: { pose: { from: "walk_slow", to: "walk", weight: () => speed / 2 },
 *     transitions: [{ to: "idle", when: () => speed <= 0.1 }] },
 * });
 * onFrame((dt) => graph.update(dt));
 */
export class AnimationStateMachine {
    private weights = new Map<string, number>();
    private source = new Map<string, number>();
    private elapsed = 0;
    private duration = 0;
    private current: string;

    constructor(readonly animator: Animator, initial: string, private readonly states: Readonly<Record<string, AnimationState>>) {
        if (!Object.hasOwn(states, initial) || animator.current) throw new Error("invalid animation graph initial state or active base clip");
        this.current = initial;
    }

    /** Current target state, including during crossfade. */
    get state(): string { return this.current; }

    /** Evaluates one transition, advances the graph and poses the animator by `dt` seconds. */
    update(dt: number): void {
        if (!Number.isFinite(dt) || dt < 0) throw new Error("animation graph step must be finite and nonnegative");
        const transition = this.states[this.current]!.transitions?.find((edge) => edge.to !== this.current && edge.when());
        if (transition) {
            if (!Object.hasOwn(this.states, transition.to)) throw new Error(`unknown animation state '${transition.to}'`);
            this.source = this.weights.size ? this.weights : this.gather(this.states[this.current]!.pose);
            this.duration = transition.fade ?? 0.2;
            if (!Number.isFinite(this.duration) || this.duration < 0) throw new Error("invalid animation crossfade duration");
            this.elapsed = 0;
            this.current = transition.to;
        }
        this.elapsed = Math.min(this.duration, this.elapsed + dt);
        const alpha = this.duration > 0 ? this.elapsed / this.duration : 1;
        const next = this.gather(this.states[this.current]!.pose, alpha);
        if (alpha < 1) {
            for (const [clip, weight] of this.source) next.set(clip, (next.get(clip) ?? 0) + weight * (1 - alpha));
        }
        for (const clip of this.weights.keys()) if (!next.has(clip)) this.animator.clearLayer(`graph:${clip}`, 0);
        for (const [clip, weight] of next) this.animator.setLayer(`graph:${clip}`, clip, { mode: "blend", weight, fade: 0 });
        this.weights = next;
        this.animator.update(dt);
    }

    private gather(root: AnimationBlend, total = 1): Map<string, number> {
        const result = new Map<string, number>();
        const visit = (node: AnimationBlend, weight: number): void => {
            if (weight === 0) return;
            if (typeof node === "string") {
                result.set(node, (result.get(node) ?? 0) + weight);
                return;
            }
            const fraction = node.weight();
            if (!Number.isFinite(fraction)) throw new Error("animation blend weight must be finite");
            const t = Math.max(0, Math.min(1, fraction));
            visit(node.from, weight * (1 - t));
            visit(node.to, weight * t);
        };
        visit(root, total);
        return result;
    }
}
