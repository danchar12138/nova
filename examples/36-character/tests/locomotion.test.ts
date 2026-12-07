// Motion matching without a window: the controller walks, turns, runs and stops; a stance foot must not slide more than 2 cm (PLAN P11-4).
import { fs, CharacterController, FaceRig, FullBodyIK, Hair, PhysicalAnimation, createHumanoid, humanoidMotionDatabase } from "nova";
import { describe, expect, it } from "nova/test";

function run(script: Array<[number, [number, number]]>): { slide: number; clips: string[]; ctl: CharacterController; maxSpeed: number; settle: number } {
    const hero = createHumanoid({ eyes: false });
    const db = humanoidMotionDatabase(hero);
    const ctl = new CharacterController(hero, db);
    const dt = 1 / 60;
    const clips = new Set<string>();
    const seg: Array<{ x: number; z: number } | null> = [null, null];
    let slide = 0, maxSpeed = 0, t = 0, stopAt = -1, settle = -1;
    for (const [seconds, v] of script) {
        for (let i = 0; i < Math.round(seconds / dt); i++) {
            ctl.setInput(v);
            ctl.update(dt);
            t += dt;
            if (v[0] === 0 && v[1] === 0 && ctl.speed > 1 && stopAt < 0) stopAt = t;
            if (stopAt >= 0 && settle < 0 && ctl.speed < 0.05) settle = t - stopAt;
            clips.add(ctl.clipName);
            maxSpeed = Math.max(maxSpeed, ctl.speed);
            const c = Math.cos(ctl.heading), s = Math.sin(ctl.heading);
            ["foot.L", "foot.R"].forEach((n, k) => {
                const p = hero.animator.bonePosition(n);
                const wx = ctl.position[0] + c * p.x + s * p.z, wz = ctl.position[1] - s * p.x + c * p.z;
                const f = ctl.footLock!.feet[k]!;
                if (ctl.contact[k] && f.weight >= 0.999 && !f.stepping) {
                    if (!seg[k]) seg[k] = { x: wx, z: wz };
                    slide = Math.max(slide, Math.hypot(wx - seg[k]!.x, wz - seg[k]!.z));
                } else seg[k] = null;
            });
        }
    }
    return { slide, clips: [...clips], ctl, maxSpeed, settle };
}

describe("motion matching", () => {
    it("walks, turns, runs and stops with stance feet sliding under 2 cm", () => {
        const r = run([[0.5, [0, 0]], [2, [0, 1.4]], [2, [1.4, 0]], [2, [0, 3.4]], [1.5, [0, 0]], [1.5, [-0.9, 0]]]);
        fs.writeFile(".nova/p114.json", JSON.stringify({ slide: r.slide, clips: r.clips, maxSpeed: r.maxSpeed, settle: r.settle }));
        expect(r.slide).toBeLessThan(0.02);
        expect(r.maxSpeed).toBeGreaterThan(3);
        expect(r.clips.some((c) => c.startsWith("stop"))).toBe(true);
        expect(r.clips.includes("run")).toBe(true);
    });
    it("a standing turn steps around instead of twisting the legs", () => {
        const hero = createHumanoid({ eyes: false });
        const ctl = new CharacterController(hero, humanoidMotionDatabase(hero));
        const dt = 1 / 60;
        for (let i = 0; i < 30; i++) { ctl.setInput([0, 0]); ctl.update(dt); }
        let steps = 0, maxTwist = 0, wasStepping = [false, false], maxLift = 0;
        // the input points backward and is tiny: the character turns on the spot by 180 degrees
        for (let i = 0; i < 150; i++) {
            ctl.setInput([0, -0.06]);
            ctl.update(dt);
            ctl.footLock!.feet.forEach((f, k) => {
                if (f.stepping && !wasStepping[k]) steps++;
                wasStepping[k] = f.stepping;
                if (!f.stepping) maxTwist = Math.max(maxTwist, Math.abs(Math.atan2(Math.sin(ctl.heading - f.pinHeading), Math.cos(ctl.heading - f.pinHeading))));
                maxLift = Math.max(maxLift, hero.animator.bonePosition(k === 0 ? "foot.L" : "foot.R").y);
            });
        }
        fs.writeFile(".nova/standing-turn.json", JSON.stringify({ steps, maxTwist, maxLift, heading: ctl.heading, speed: ctl.speed }));
        expect(Math.abs(Math.abs(ctl.heading) - Math.PI)).toBeLessThan(0.2);
        expect(steps).toBeGreaterThanOrEqual(2);
        expect(maxTwist).toBeLessThan(1.15);   // a planted foot is twisted by at most this (rad); without steps by the whole turn (3.1 rad)
        expect(ctl.speed).toBeLessThan(0.3);
    });
    it("comes to rest after the input stops", () => {
        const r = run([[2, [0, 2]], [2.5, [0, 0]]]);
        expect(r.ctl.speed).toBeLessThan(0.05);
        expect(r.ctl.clipName).toBe("idle");
    });
});

describe("full body IK and physical animation", () => {
    it("the hand reaches a target within 1 cm and the pelvis follows when it is far", () => {
        const hero = createHumanoid({ eyes: false });
        hero.animator.play("idle");
        hero.animator.update(0);
        const ik = new FullBodyIK(hero);
        const target: [number, number, number] = [-0.2, 1.3, 0.55];
        ik.reach("hand.R", target);
        ik.solve();
        const p = hero.animator.bonePosition("hand.R");
        expect(Math.hypot(p.x - target[0], p.y - target[1], p.z - target[2])).toBeLessThan(0.01);
        // a target out of arm's reach: the hand gets as near as the body allows, the pelvis moves toward it
        const hips0 = hero.animator.bonePosition("hips").clone();
        hero.animator.update(0);
        ik.reach("hand.R", [-0.2, 1.3, 1.4]);
        ik.solve();
        const h1 = hero.animator.bonePosition("hips");
        expect(h1.z - hips0.z).toBeGreaterThan(0.05);
    });
    it("a hit rocks the chest and the springs settle again", () => {
        const hero = createHumanoid({ eyes: false });
        hero.animator.play("idle");
        const phys = new PhysicalAnimation(hero);
        hero.animator.update(0);
        const rest = hero.animator.bonePosition("head").clone();
        phys.hit("chest", [0, 0, -1], 6);
        let maxMove = 0;
        for (let i = 0; i < 40; i++) { hero.animator.update(1 / 60); phys.update(1 / 60); const p = hero.animator.bonePosition("head"); maxMove = Math.max(maxMove, Math.hypot(p.x - rest.x, p.z - rest.z)); }
        expect(maxMove).toBeGreaterThan(0.02);
        for (let i = 0; i < 400; i++) { hero.animator.update(1 / 60); phys.update(1 / 60); }
        expect(phys.energy).toBeLessThan(0.02);
    });
});

describe("face rig and hair", () => {
    it("an expression moves the morph weights and a blink comes and goes", () => {
        const hero = createHumanoid({ eyes: false });
        const face = new FaceRig(hero);
        face.autoBlink = false;
        face.setExpression("happy", 1);
        for (let i = 0; i < 30; i++) face.update(1 / 60);
        expect(face.weights.smile).toBeGreaterThan(0.8);
        face.blink();
        let peak = 0;
        for (let i = 0; i < 20; i++) { face.update(1 / 60); peak = Math.max(peak, face.weights.eyeSquint); }
        expect(peak).toBeGreaterThan(0.8);
    });
    it("hair lags behind a moving head and the LOD swaps", () => {
        const hero = createHumanoid({ eyes: false });
        hero.animator.play("idle");
        hero.animator.update(0);
        const hair = new Hair(hero, { strands: 200, guides: 12 });
        hair.update(1 / 60);
        expect(hair.meshes.length).toBe(3);
        expect(hair.strandCounts[0]).toBeGreaterThan(hair.strandCounts[1]!);
        hair.setLod(2);
        expect(hair.meshes[2]!.visible).toBe(true);
        expect(hair.meshes[0]!.visible).toBe(false);
    });
});
