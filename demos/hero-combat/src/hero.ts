// The hero's look and body language: a procedural humanoid with strand hair, skin that scatters light, eyes, a face rig, a cloth cape and a sword.
// The movement comes from motion matching (CharacterController, inside Game); this file lays the fighting on top of it every fixed step, in the
// order the character system wants: clip pose and foot lock -> torso twist and lean -> full body IK for the sword arm -> springs of the hit reaction
// -> eyes. Attacks are keyframed hand and blade paths (the hand is moved by IK, the torso follows with a twist); the dodge roll is a tucked pose
// of the legs and spine with the whole body turning over its centre.
import {
    CharacterController, ClothMaterial, Color, CylinderGeometry, BoxGeometry, SphereGeometry, FaceRig, FullBodyIK, Group, Hair, Mesh, MeshStandardMaterial,
    PhysicalAnimation, Quaternion, SkinMaterial, Vector3, createCape, createHumanoid,
} from "nova";
import type { Camera, Humanoid, Scene } from "nova";
import { DODGE } from "./game";
import type { Game } from "./game";

type V3 = [number, number, number];
interface Pose { hand: V3; blade: V3; twist: number; lean: number }

const GUARD: Pose = { hand: [-0.26, 1.12, 0.4], blade: [-0.1, 0.7, 0.7], twist: 0, lean: 0.04 };

/** [windup, strike, follow-through] of every attack; the guard pose is the start and the end. */
const ATTACKS: Record<string, { poses: [Pose, Pose, Pose]; twoHanded: boolean }> = {
    light0: {
        twoHanded: false,
        poses: [
            { hand: [-0.52, 1.42, -0.02], blade: [-0.55, 0.55, -0.6], twist: -0.65, lean: 0 },
            { hand: [0.0, 1.22, 0.58], blade: [0.55, 0.05, 0.85], twist: 0.15, lean: 0.1 },
            { hand: [0.42, 1.18, 0.32], blade: [1, 0, 0.15], twist: 0.7, lean: 0.12 },
        ],
    },
    light1: {
        twoHanded: false,
        poses: [
            { hand: [0.3, 1.25, 0.2], blade: [0.85, 0.2, 0.2], twist: 0.6, lean: 0 },
            { hand: [-0.2, 1.28, 0.6], blade: [-0.5, 0.1, 0.85], twist: -0.1, lean: 0.1 },
            { hand: [-0.55, 1.2, 0.3], blade: [-1, 0, 0.1], twist: -0.65, lean: 0.12 },
        ],
    },
    light2: {
        twoHanded: true,
        poses: [
            { hand: [-0.28, 1.95, -0.12], blade: [0, 0.95, -0.3], twist: -0.2, lean: -0.25 },
            { hand: [-0.18, 1.18, 0.68], blade: [0, -0.25, 0.95], twist: 0.1, lean: 0.45 },
            { hand: [-0.16, 0.8, 0.62], blade: [0, -0.75, 0.65], twist: 0.1, lean: 0.5 },
        ],
    },
    heavy: {
        twoHanded: true,
        poses: [
            { hand: [-0.5, 1.35, -0.2], blade: [-0.95, 0.15, -0.25], twist: -1.1, lean: 0 },
            { hand: [0.05, 1.1, 0.62], blade: [0.45, 0, 0.9], twist: 0.2, lean: 0.2 },
            { hand: [0.45, 1.0, 0.3], blade: [1, -0.1, 0], twist: 1.3, lean: 0.15 },
        ],
    },
};

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const mix3 = (a: V3, b: V3, t: number): V3 => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const easeOut = (t: number): number => 1 - (1 - t) * (1 - t);
const easeIn = (t: number): number => t * t * t;
const easeInOut = (t: number): number => t * t * (3 - 2 * t);
const mixPose = (a: Pose, b: Pose, t: number): Pose => ({ hand: mix3(a.hand, b.hand, t), blade: mix3(a.blade, b.blade, t), twist: mix(a.twist, b.twist, t), lean: mix(a.lean, b.lean, t) });

/** The pose of an attack at time `t`: guard -> windup -> strike (fast) -> follow-through -> back to guard. */
function attackPose(name: string, t: number, hit: number, total: number): Pose {
    const [w, s, f] = ATTACKS[name]!.poses;
    const tw = hit * 0.7, ts = hit + 0.04, tf = ts + 0.12;
    if (t < tw) return mixPose(GUARD, w, easeOut(t / tw));
    if (t < ts) return mixPose(w, s, easeIn((t - tw) / (ts - tw)));
    if (t < tf) return mixPose(s, f, easeOut((t - ts) / (tf - ts)));
    return mixPose(f, GUARD, easeInOut(Math.min(1, (t - tf) / Math.max(0.05, total - tf))));
}

export class HeroRig {
    readonly humanoid: Humanoid;
    readonly hair: Hair | null = null;
    readonly face: FaceRig | null = null;
    readonly cape: ReturnType<typeof createCape> | null = null;
    readonly ik: FullBodyIK;
    readonly physical: PhysicalAnimation;
    readonly sword = new Group();
    private readonly q = new Quaternion();
    private readonly qx = new Quaternion();
    private readonly up = new Vector3(0, 1, 0);
    private readonly tmp = new Vector3();
    private local = new Float32Array(0);
    private bladeDir: V3 = [-0.15, 0.55, 0.8];
    private shout = 0;

    /** `headless`: no hair, face or cape (they need the GPU), for tools that run the pose code without a window. */
    constructor(scene: Scene, headless = false) {
        const skin = new SkinMaterial({ baseColor: new Color(0.62, 0.44, 0.35) });
        this.humanoid = createHumanoid({
            skin,
            shirt: new ClothMaterial({ baseColor: new Color(0x23314d), specularRoughness: 0.7 }),
            trousers: new ClothMaterial({ baseColor: new Color(0x1c1c20) }),
            shoes: new MeshStandardMaterial({ color: 0x15100c, roughness: 0.5 }),
            irisColor: 0x3f7f8f,
            eyes: !headless,
        });
        scene.add(this.humanoid.root);
        if (!headless) {
            this.hair = new Hair(this.humanoid, { style: "long", color: 0x4a2a16, strands: 1600, seed: 21 });
            this.face = new FaceRig(this.humanoid);
            this.cape = createCape(this.humanoid, { material: new ClothMaterial({ baseColor: new Color(0x8c1c20), fuzzWeight: 0.8 }) });
            scene.add(this.cape.mesh);
        }
        this.ik = new FullBodyIK(this.humanoid);
        this.physical = new PhysicalAnimation(this.humanoid);
        this.local = new Float32Array(this.humanoid.skeleton.names.length * 10);
        this.buildSword();
        this.humanoid.root.add(this.sword);
    }

    private buildSword(): void {
        const steel = new MeshStandardMaterial({ color: 0xe6e8ec, metalness: 0.85, roughness: 0.3 });
        const gold = new MeshStandardMaterial({ color: 0xc9a14a, metalness: 1, roughness: 0.35 });
        const leather = new MeshStandardMaterial({ color: 0x2a1a10, roughness: 0.8 });
        const parts: Array<[Mesh, number]> = [
            [new Mesh(new BoxGeometry(0.05, 0.92, 0.012), steel), 0.58],
            [new Mesh(new BoxGeometry(0.22, 0.03, 0.045), gold), 0.115],
            [new Mesh(new CylinderGeometry(0.02, 0.02, 0.2, 10), leather), 0],
            [new Mesh(new SphereGeometry(0.032, 12, 8), gold), -0.12],
        ];
        for (const [m, y] of parts) { m.position.y = y; m.castShadow = true; this.sword.add(m); }
    }

    /** Pushes the chest when the hero is hit; `dir` is the world direction of the blow (x, z). */
    hurt(dir: [number, number], heading: number): void {
        const c = Math.cos(heading), s = Math.sin(heading);
        this.physical.hit("chest", [c * dir[0] - s * dir[1], 0, s * dir[0] + c * dir[1]], 7);
    }

    /** A short shout with the mouth open (attacks). */
    yell(): void { this.shout = 0.3; }

    /** Called after every fixed step's locomotion pose (Game.onHeroPose). */
    pose(game: Game, dt: number): void {
        const hero = game.hero, h = this.humanoid, ctl: CharacterController = game.controller;
        const an = h.animator;
        const heading = ctl.heading;
        this.ik.clear();
        const mode = hero.mode;
        const attack = mode === "light" ? `light${hero.combo}` : mode === "heavy" ? "heavy" : "";
        // restore the root's plain yaw (dodge and death tilt it)
        h.root.quaternion.setFromAxisAngle(this.up, heading);
        let blade = this.bladeDir;
        if (attack) {
            const spec = hero.attack;
            const p = attackPose(attack, hero.t, spec.hit, spec.total);
            this.twist(an, p.twist, p.lean);
            this.ik.reach("hand.R", p.hand, 1);
            if (ATTACKS[attack]!.twoHanded) {
                const b = p.blade, l = Math.hypot(b[0], b[1], b[2]) || 1;
                this.ik.reach("hand.L", [p.hand[0] - (b[0] / l) * 0.2 + 0.03, p.hand[1] - (b[1] / l) * 0.2, p.hand[2] - (b[2] / l) * 0.2], 1);
            } else this.ik.reach("hand.L", [0.34 + p.twist * 0.1, 1.02, 0.2], 0.9);
            blade = p.blade;
            this.bladeDir = blade;
        } else {
            // ready stance: the blade rests forward and low; a locked target is looked at
            blade = this.bladeDir = [mix(this.bladeDir[0], GUARD.blade[0], 0.15), mix(this.bladeDir[1], GUARD.blade[1], 0.15), mix(this.bladeDir[2], GUARD.blade[2], 0.15)];
            const target = game.lockedEnemy;
            if (target && mode !== "dodge" && mode !== "dead") {
                const dx = target.x - ctl.position[0], dz = target.z - ctl.position[1];
                const c = Math.cos(heading), s = Math.sin(heading);
                this.ik.look([c * dx - s * dz, 1.5, s * dx + c * dz], 0.7);
            }
        }
        if (mode === "dodge") this.tuck(game, hero.t / DODGE.total);
        else if (mode === "dead") this.fall(game, Math.min(1, hero.t / 0.8));
        this.ik.solve();
        this.physical.update(dt);

        // face
        this.shout = Math.max(0, this.shout - dt);
        if (mode === "light" || mode === "heavy") this.face?.setExpression("angry", 0.9);
        else if (mode === "hurt" || mode === "dead") this.face?.setExpression("surprised", 0.8);
        else if (game.state === "won") this.face?.setExpression("happy", 0.8);
        else this.face?.setExpression("neutral", 0);
        this.face?.say(this.shout > 0 ? "aa" : "rest", this.shout > 0 ? 0.7 : 0);

        // the sword rides on the right hand with its own orientation
        const hp = an.bonePosition("hand.R");
        const l = Math.hypot(blade[0], blade[1], blade[2]) || 1;
        this.tmp.set(blade[0] / l, blade[1] / l, blade[2] / l);
        this.q.setFromUnitVectors(this.up, this.tmp);
        this.sword.quaternion.copy(this.q);
        this.sword.position.set(hp.x, hp.y, hp.z);
    }

    /** Twists the spine about the vertical and leans it forward (before the IK, which then puts the hands where the keyframes say). */
    private twist(an: Humanoid["animator"], twist: number, lean: number): void {
        const l = an.readLocal(this.local);
        const sk = this.humanoid.skeleton;
        const rot = (name: string, ay: number, ax: number): void => {
            const o = sk.nodeIndex(name) * 10 + 3;
            const sy = Math.sin(ay / 2), cy = Math.cos(ay / 2), sx = Math.sin(ax / 2), cx = Math.cos(ax / 2);
            // delta = qy * qx
            const dq: [number, number, number, number] = [cy * sx, sy * cx, -sy * sx, cy * cx];
            const q: [number, number, number, number] = [l[o]!, l[o + 1]!, l[o + 2]!, l[o + 3]!];
            l[o] = dq[3] * q[0] + dq[0] * q[3] + dq[1] * q[2] - dq[2] * q[1];
            l[o + 1] = dq[3] * q[1] - dq[0] * q[2] + dq[1] * q[3] + dq[2] * q[0];
            l[o + 2] = dq[3] * q[2] + dq[0] * q[1] - dq[1] * q[0] + dq[2] * q[3];
            l[o + 3] = dq[3] * q[3] - dq[0] * q[0] - dq[1] * q[1] - dq[2] * q[2];
        };
        rot("hips", twist * 0.12, lean * 0.15);
        rot("spine", twist * 0.22, lean * 0.3);
        rot("spine1", twist * 0.33, lean * 0.3);
        rot("chest", twist * 0.33, lean * 0.25);
        an.writeLocal(l);
    }

    /** The roll: legs and spine curled, the whole body turning forward once about its centre. */
    private tuck(game: Game, u: number): void {
        const an = this.humanoid.animator, sk = this.humanoid.skeleton;
        const w = easeInOut(Math.min(1, u / 0.2)) * (1 - easeInOut(Math.max(0, (u - 0.8) / 0.2)));
        const l = an.readLocal(this.local);
        const pre = (name: string, ax: number): void => {
            const o = sk.nodeIndex(name) * 10 + 3;
            const sx = Math.sin(ax / 2), cx = Math.cos(ax / 2);
            const q: [number, number, number, number] = [l[o]!, l[o + 1]!, l[o + 2]!, l[o + 3]!];
            l[o] = cx * q[0] + sx * q[3];
            l[o + 1] = cx * q[1] - sx * q[2];
            l[o + 2] = cx * q[2] + sx * q[1];
            l[o + 3] = cx * q[3] - sx * q[0];
        };
        for (const s of ["L", "R"]) { pre(`thigh.${s}`, -1.75 * w); pre(`shin.${s}`, 2.2 * w); pre(`foot.${s}`, -0.4 * w); }
        pre("spine", 0.55 * w); pre("spine1", 0.55 * w); pre("chest", 0.4 * w); pre("neck", 0.5 * w);
        an.writeLocal(l);
        // turn over about the centre of the body (a little above the hips so the curled body clears the floor)
        const ctl = game.controller;
        const roll = easeInOut(Math.min(1, u / 0.92)) * Math.PI * 2;
        const root = this.humanoid.root;
        root.quaternion.setFromAxisAngle(this.up, ctl.heading);
        this.qx.setFromAxisAngle(this.tmp.set(1, 0, 0), roll);
        root.quaternion.multiply(this.qx);
        const lift = 0.62 * w;
        this.tmp.set(0, 0.72, 0).applyQuaternion(root.quaternion);
        root.position.set(ctl.position[0] - this.tmp.x, 0.72 + lift * 0.4 - this.tmp.y, ctl.position[1] - this.tmp.z);
    }

    private fall(game: Game, u: number): void {
        const root = this.humanoid.root, ctl = game.controller;
        root.quaternion.setFromAxisAngle(this.up, ctl.heading);
        this.qx.setFromAxisAngle(this.tmp.set(1, 0, 0), -easeInOut(u) * (Math.PI / 2 - 0.05));
        root.quaternion.multiply(this.qx);
        root.position.set(ctl.position[0], 0.18 * u, ctl.position[1]);
    }

    /** Once per frame, after the fixed steps: the soft things that follow the body. */
    update(dt: number, camera: Camera): void {
        this.face?.update(dt);
        this.hair?.update(dt, camera);
        this.cape?.update(dt);
    }
}
