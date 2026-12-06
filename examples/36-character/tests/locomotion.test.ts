// Motion matching without a window: the controller walks, turns, runs and stops; a stance foot must not slide more than 2 cm (PLAN P11-4).
import { CharacterController, createHumanoid, humanoidMotionDatabase } from "nova";
import { describe, expect, it } from "nova/test";

function run(script: Array<[number, [number, number]]>): { slide: number; clips: string[]; ctl: CharacterController; maxSpeed: number } {
    const hero = createHumanoid({ eyes: false });
    const db = humanoidMotionDatabase(hero);
    const ctl = new CharacterController(hero, db);
    const dt = 1 / 60;
    const clips = new Set<string>();
    const seg: Array<{ x: number; z: number } | null> = [null, null];
    let slide = 0, maxSpeed = 0;
    for (const [seconds, v] of script) {
        for (let i = 0; i < Math.round(seconds / dt); i++) {
            ctl.setInput(v);
            ctl.update(dt);
            clips.add(ctl.clipName);
            maxSpeed = Math.max(maxSpeed, ctl.speed);
            const c = Math.cos(ctl.heading), s = Math.sin(ctl.heading);
            ["foot.L", "foot.R"].forEach((n, k) => {
                const p = hero.animator.bonePosition(n);
                const wx = ctl.position[0] + c * p.x + s * p.z, wz = ctl.position[1] - s * p.x + c * p.z;
                const f = ctl.footLock!.feet[k]!;
                if (ctl.contact[k] && f.weight >= 0.999) {
                    if (!seg[k]) seg[k] = { x: wx, z: wz };
                    slide = Math.max(slide, Math.hypot(wx - seg[k]!.x, wz - seg[k]!.z));
                } else seg[k] = null;
            });
        }
    }
    return { slide, clips: [...clips], ctl, maxSpeed };
}

describe("motion matching", () => {
    it("walks, turns, runs and stops with stance feet sliding under 2 cm", () => {
        const r = run([[0.5, [0, 0]], [2, [0, 1.4]], [2, [1.4, 0]], [2, [0, 3.4]], [1.5, [0, 0]], [1.5, [-0.9, 0]]]);
        expect(r.slide).toBeLessThan(0.02);
        expect(r.maxSpeed).toBeGreaterThan(3);
        expect(r.clips.some((c) => c.startsWith("stop"))).toBe(true);
        expect(r.clips.includes("run")).toBe(true);
    });
    it("comes to rest after the input stops", () => {
        const r = run([[2, [0, 2]], [2.5, [0, 0]]]);
        expect(r.ctl.speed).toBeLessThan(0.05);
        expect(r.ctl.clipName).toBe("idle");
    });
});
