// How the enemies look and move: grunts and brutes are cheap procedural humanoids (one skinned mesh, the same locomotion clips, a weapon and an arm
// swing by IK), drones are floating machines of a few primitives. Each one follows its state in Game (patrol, chase, attack, hurt, dead): the view
// never decides anything, it only shows. Hits make the body rock (PhysicalAnimation springs) and flash; deaths knock grunts and brutes down and tear drones apart.
import {
    BoxGeometry, Color, CylinderGeometry, FullBodyIK, Group, Mesh, MeshStandardMaterial, PhysicalAnimation, Quaternion, SphereGeometry, TorusGeometry, Vector3,
    createHumanoid,
} from "nova";
import type { Humanoid, Scene } from "nova";
import { ENEMY_TYPES } from "./game";
import type { Bolt, Enemy, Game } from "./game";

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
const CLIPS: Array<[number, string, number]> = [[0.15, "idle", 0], [0.95, "walk_slow", 0.9], [1.7, "walk", 1.4], [2.4, "walk_fast", 2.0], [99, "run", 3.4]];
const up = new Vector3(0, 1, 0);

export class EnemyView {
    readonly root = new Group();
    private readonly material: MeshStandardMaterial;
    private readonly humanoid: Humanoid | null = null;
    private readonly ik: FullBodyIK | null = null;
    private readonly physical: PhysicalAnimation | null = null;
    private readonly weapon = new Group();
    private readonly glow: MeshStandardMaterial;
    private readonly ring: Mesh | null = null;
    private x: number;
    private z: number;
    private h: number;
    private clip = "";
    private bladeDir: [number, number, number] = [0, -0.4, 0.9];
    private readonly q = new Quaternion();
    private readonly qx = new Quaternion();
    private readonly tmp = new Vector3();
    /** Seconds after the death before the body is taken away. */
    private gone = false;
    private fell = 0;

    constructor(readonly enemy: Enemy, scene: Scene) {
        this.x = enemy.x; this.z = enemy.z; this.h = enemy.heading;
        const kind = enemy.kind;
        const color = kind === "grunt" ? 0x5a3028 : kind === "brute" ? 0x3a3c44 : 0x2c3036;
        this.material = new MeshStandardMaterial({ color, roughness: kind === "brute" ? 0.45 : 0.75, metalness: kind === "brute" ? 0.7 : 0.1, emissive: new Color(1, 0.5, 0.3), emissiveIntensity: 0 });
        this.glow = new MeshStandardMaterial({
            color: 0x100505, roughness: 0.4, emissive: kind === "drone" ? new Color(0.3, 0.9, 1) : new Color(1, 0.25, 0.1), emissiveIntensity: kind === "drone" ? 8 : 10,
        });
        if (kind === "drone") {
            const body = new Mesh(new SphereGeometry(0.3, 24, 16), this.material);
            body.castShadow = true;
            const ring = this.ring = new Mesh(new TorusGeometry(0.46, 0.05, 10, 32), this.glow);
            ring.rotation.x = Math.PI / 2;
            const lens = new Mesh(new SphereGeometry(0.11, 12, 8), this.glow);
            lens.position.set(0, 0.02, 0.26);
            for (const s of [-1, 1]) {
                const fin = new Mesh(new BoxGeometry(0.04, 0.3, 0.34), this.material);
                fin.position.set(0.3 * s, 0, -0.08);
                fin.castShadow = true;
                this.root.add(fin);
            }
            this.root.add(body, ring, lens);
        } else {
            const h = this.humanoid = createHumanoid({ crowd: true, skin: this.material });
            this.root.add(h.root);
            this.ik = new FullBodyIK(h);
            this.physical = new PhysicalAnimation(h);
            const brute = kind === "brute";
            if (brute) h.root.scale.setScalar(1.28);
            // eyes: two glowing slits that ride on the head
            const eyes = new Mesh(new BoxGeometry(0.15, 0.02, 0.02), this.glow);
            eyes.name = "eyes";
            h.root.add(eyes);
            const metal = new MeshStandardMaterial({ color: 0x777b82, roughness: 0.35, metalness: 1 });
            const wood = new MeshStandardMaterial({ color: 0x3a2616, roughness: 0.8 });
            if (brute) {
                const shaft = new Mesh(new CylinderGeometry(0.03, 0.03, 1.0, 8), wood);
                shaft.position.y = 0.35;
                const head = new Mesh(new BoxGeometry(0.34, 0.26, 0.26), metal);
                head.position.y = 0.88;
                for (const m of [shaft, head]) { m.castShadow = true; this.weapon.add(m); }
                for (const s of [-1, 1]) {
                    const pad = new Mesh(new SphereGeometry(0.15, 12, 8), metal);
                    pad.name = s > 0 ? "pad.L" : "pad.R";
                    pad.scale.set(1.2, 0.7, 1);
                    h.root.add(pad);
                }
            } else {
                const blade = new Mesh(new BoxGeometry(0.1, 0.5, 0.018), metal);
                blade.position.y = 0.33;
                const grip = new Mesh(new CylinderGeometry(0.02, 0.02, 0.16, 8), wood);
                for (const m of [blade, grip]) { m.castShadow = true; this.weapon.add(m); }
            }
            h.root.add(this.weapon);
        }
        this.root.position.set(this.x, 0, this.z);
        scene.add(this.root);
    }

    /** Where the head is (for the health bar and the lock marker). */
    headPosition(): [number, number, number] {
        const k = this.enemy.kind;
        return [this.x, k === "drone" ? 2.05 : k === "brute" ? 2.75 : 2.2, this.z];
    }

    /** The place on the body where a hit lands. */
    bodyPosition(): [number, number, number] {
        return [this.x, this.enemy.kind === "drone" ? 1.6 : this.enemy.kind === "brute" ? 1.5 : 1.2, this.z];
    }

    hit(dir: [number, number]): void {
        if (!this.physical || !this.humanoid) return;
        const c = Math.cos(this.h), s = Math.sin(this.h);
        // the blow travels along `dir` in the world: into the model's frame
        this.physical.hit("chest", [c * dir[0] - s * dir[1], 0, s * dir[0] + c * dir[1]], 9);
    }

    update(game: Game, dt: number, time: number): void {
        const e = this.enemy, T = ENEMY_TYPES[e.kind];
        const k = 1 - Math.exp(-dt * 18);
        this.x += (e.x - this.x) * k;
        this.z += (e.z - this.z) * k;
        this.h += wrap(e.heading - this.h) * (1 - Math.exp(-dt * 14));
        const flash = Math.max(0, 1 - e.sinceHit / 0.16);
        this.material.emissiveIntensity = flash * 0.35;
        if (this.gone) return;
        const adt = game.frozen ? 0 : dt;
        if (e.kind === "drone") this.updateDrone(e, T.windup, time);
        else this.updateHumanoid(e, T.windup, T.recover, adt, game);
    }

    private updateDrone(e: Enemy, windup: number, time: number): void {
        if (e.state === "dead") { this.root.visible = false; this.gone = true; return; }
        const bob = Math.sin(time * 2.3 + e.id) * 0.07;
        this.root.position.set(this.x, 1.55 + bob, this.z);
        this.root.rotation.set(0, this.h, 0);
        const speed = Math.hypot(e.vx, e.vz);
        this.root.rotation.x = Math.min(0.35, speed * 0.1);
        this.ring!.rotation.z = time * (e.state === "attack" ? 9 : 2);
        const charge = e.state === "attack" ? Math.min(1, e.t / windup) : 0;
        this.glow.emissiveIntensity = 8 + charge * 70;
        this.glow.emissive.setRGB(0.3 + charge * 0.9, 0.9 - charge * 0.65, 1 - charge * 0.9);
    }

    private updateHumanoid(e: Enemy, windup: number, recover: number, dt: number, game: Game): void {
        const h = this.humanoid!, ik = this.ik!, an = h.animator;
        this.root.position.set(this.x, 0, this.z);
        h.root.quaternion.setFromAxisAngle(up, this.h);
        const dead = e.state === "dead";
        let hand: [number, number, number] | null = null;
        if (dead) {
            this.fell = Math.min(1, this.fell + dt / 0.5);
            const f = this.fell * this.fell * (3 - 2 * this.fell);
            this.qx.setFromAxisAngle(this.tmp.set(1, 0, 0), -f * (Math.PI / 2 - 0.08));
            h.root.quaternion.multiply(this.qx);
            h.root.position.y = 0.16 * f * (e.kind === "brute" ? 1.28 : 1);
            if (this.clip !== "idle") { an.play("idle", { fade: 0.1 }); this.clip = "idle"; }
            if (e.deadT > 5.5) {
                const s = Math.max(0, 1 - (e.deadT - 5.5) / 0.6) * (e.kind === "brute" ? 1.28 : 1);
                h.root.scale.setScalar(s);
                if (s === 0) { this.root.visible = false; this.gone = true; }
            }
        } else {
            const speed = Math.hypot(e.vx, e.vz);
            let name = "run", base = 3.4;
            for (const [limit, n, v] of CLIPS) if (speed < limit) { name = n; base = v; break; }
            if (e.state === "attack" || e.state === "hurt") { name = "idle"; base = 0; }
            if (name !== this.clip) { an.play(name, { fade: 0.2, speed: base > 0 ? Math.max(0.7, Math.min(1.4, speed / base)) : 1 }); this.clip = name; }
            else if (base > 0) an.play(name, { speed: Math.max(0.7, Math.min(1.4, speed / base)) });
            if (e.state === "attack") {
                // raise the weapon while it winds up, bring it down at the strike, then let it sink
                const t = e.t;
                if (t < windup) {
                    const u = Math.min(1, t / windup), s = 1 - (1 - u) * (1 - u);
                    hand = [-0.28 + 0.03 * s, 0.95 + 0.95 * s, 0.15 - 0.25 * s];
                    this.bladeDir = [0, 0.5 + 0.5 * s, -0.4 * s];
                } else {
                    const u = Math.min(1, (t - windup) / 0.14), s = u * u;
                    const r = Math.min(1, Math.max(0, (t - windup - 0.2) / Math.max(0.1, recover - 0.2)));
                    hand = [-0.2, 1.9 - 1.05 * s + 0.2 * r, -0.1 + 0.95 * s - 0.5 * r];
                    this.bladeDir = [0, 1 - 1.5 * s + 0.5 * r, -0.4 + 1.2 * s - 0.6 * r];
                }
            } else {
                this.bladeDir = [0.05, -0.55, 0.65];
            }
            if (e.state === "hurt") {
                const u = Math.min(1, e.t / Math.max(0.05, e.hurtTime));
                h.root.quaternion.multiply(this.qx.setFromAxisAngle(this.tmp.set(1, 0, 0), -0.35 * Math.sin(u * Math.PI)));
            }
        }
        an.update(dt);
        if (hand) ik.reach("hand.R", hand, 1); else ik.reach("hand.R", null);
        if (e.state === "attack" && hand) ik.reach("hand.L", [hand[0] + 0.12, hand[1] - 0.14, hand[2] + 0.04], 0.8); else ik.reach("hand.L", null);
        if (!dead) {
            const dx = game.position[0] - this.x, dz = game.position[1] - this.z;
            const c = Math.cos(this.h), s = Math.sin(this.h);
            ik.look([c * dx - s * dz, 1.5, s * dx + c * dz], e.state === "patrol" ? 0.25 : 0.7);
        }
        ik.solve();
        this.physical!.update(dt);
        // attachments
        const head = an.bonePosition("head");
        const eyes = h.root.getObjectByName("eyes");
        if (eyes) {
            eyes.visible = !dead;
            eyes.position.set(head.x, head.y + 0.115, head.z + 0.09);
            eyes.quaternion.copy(this.q.identity());
        }
        for (const side of ["L", "R"]) {
            const pad = h.root.getObjectByName(`pad.${side}`);
            if (pad) { const p = an.bonePosition(`shoulder.${side}`); pad.position.set(p.x + (side === "L" ? 0.1 : -0.1), p.y + 0.04, p.z); }
        }
        const hp = an.bonePosition("hand.R");
        this.weapon.position.set(hp.x, hp.y, hp.z);
        const b = this.bladeDir, l = Math.hypot(b[0], b[1], b[2]) || 1;
        this.tmp.set(b[0] / l, b[1] / l, b[2] / l);
        this.weapon.quaternion.setFromUnitVectors(up, this.tmp);
    }

    dispose(scene: Scene): void { scene.remove(this.root); }
}

/** The energy bolts the drones shoot: a pool of glowing streaks. */
export class BoltViews {
    private readonly meshes: Mesh[] = [];
    private readonly material = new MeshStandardMaterial({ color: 0x200404, emissive: new Color(1, 0.22, 0.06), emissiveIntensity: 60, roughness: 0.5 });
    private readonly dir = new Vector3();

    constructor(scene: Scene) {
        for (let i = 0; i < 12; i++) {
            const m = new Mesh(new SphereGeometry(0.09, 10, 8), this.material);
            m.scale.set(1, 1, 3.2);
            m.visible = false;
            scene.add(m);
            this.meshes.push(m);
        }
    }

    update(bolts: Bolt[]): void {
        this.meshes.forEach((m, i) => {
            const b = bolts[i];
            m.visible = !!b;
            if (!b) return;
            m.position.set(b.x, b.y, b.z);
            this.dir.set(b.vx, b.vy, b.vz).normalize();
            m.quaternion.setFromUnitVectors(this.tmpZ, this.dir);
        });
    }
    private readonly tmpZ = new Vector3(0, 0, 1);
}
