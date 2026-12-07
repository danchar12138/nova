// The follow camera. Its yaw is an input of the game (movement is relative to it), so it is simulated in the fixed step like everything else: the same
// mouse movements give the same camera. It orbits the hero's shoulder, helps to keep a locked enemy in view, shakes with the impacts and stays out of
// walls and props: a ray from the shoulder toward the wanted place stops short of whatever is in the way, and the camera comes back out slowly.
import type { Game } from "./game";
import { PROPS, STATIC_MASK } from "./level";

type V3 = [number, number, number];

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

/** Distance along the ray (origin o, unit direction d) to an axis aligned box, or Infinity. */
function rayBox(o: V3, d: V3, min: V3, max: V3): number {
    let t0 = 0, t1 = Infinity;
    for (let i = 0; i < 3; i++) {
        if (Math.abs(d[i]!) < 1e-9) { if (o[i]! < min[i]! || o[i]! > max[i]!) return Infinity; continue; }
        let a = (min[i]! - o[i]!) / d[i]!, b = (max[i]! - o[i]!) / d[i]!;
        if (a > b) [a, b] = [b, a];
        t0 = Math.max(t0, a);
        t1 = Math.min(t1, b);
        if (t0 > t1) return Infinity;
    }
    return t0;
}

export class CameraRig {
    yaw = Math.PI;
    pitch = 0.3;
    distance = 5.4;
    /** The place and the point looked at, after collision and shake. */
    readonly position: V3 = [0, 3, 14];
    readonly target: V3 = [0, 1.5, 10];
    /** Current length of the arm (shortened by obstacles). */
    arm = 5.4;
    private pivot: V3 = [0, 1.5, 10];
    private lookAt: V3 = [0, 1.5, 10];
    private kick = 0;

    constructor(private readonly game: Game) { this.reset(); }

    reset(): void {
        const [x, z] = this.game.position;
        this.yaw = this.game.heading;
        this.pitch = 0.3;
        this.pivot = [x, 1.55, z];
        this.lookAt = [x, 1.5, z];
        this.arm = this.distance;
        this.update(0, 0, 1 / 60);
    }

    /** One fixed step: `dx`, `dy` are mouse movements (pixels) and `turn` the keyboard turn (-1..1). */
    update(dx: number, dy: number, dt: number, turn = 0): void {
        const game = this.game;
        const [hx, hz] = game.position;
        this.yaw = wrap(this.yaw - dx * 0.0032 - turn * 2.2 * dt);
        this.pitch = Math.min(1.15, Math.max(-0.12, this.pitch + dy * 0.0026));
        const locked = game.lockedEnemy;
        let wantArm = this.distance, wantPitch = -1;
        if (locked) {
            // swing round behind the hero so that the enemy is in front of it, a little higher when it is far
            const ex = locked.x - hx, ez = locked.z - hz;
            const dist = Math.hypot(ex, ez);
            const goal = Math.atan2(ex, ez);
            this.yaw = wrap(this.yaw + wrap(goal - this.yaw) * (1 - Math.exp(-3.2 * dt)));
            wantArm = this.distance + Math.min(2.2, dist * 0.22);
            wantPitch = 0.26 + Math.min(0.2, dist * 0.02);
            this.pitch += (wantPitch - this.pitch) * (1 - Math.exp(-2 * dt));
        }
        const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
        // the shoulder follows the hero with a little lag (smooth, but never far)
        const k = 1 - Math.exp(-14 * dt);
        this.pivot = [this.pivot[0] + (hx - this.pivot[0]) * k, 1.55 + (locked ? 0 : 0), this.pivot[2] + (hz - this.pivot[2]) * k];
        if (dt === 0 || Math.hypot(this.pivot[0] - hx, this.pivot[2] - hz) > 1.2) this.pivot = [hx, 1.55, hz];
        // the camera hangs behind the pivot (opposite to the looking direction), to the right a little
        const back: V3 = [-sy * cp, sp, -cy * cp];
        const side: V3 = [cy, 0, -sy];
        const shoulder = 0.45;
        const start: V3 = [this.pivot[0] + side[0] * shoulder * -1, this.pivot[1], this.pivot[2] + side[2] * shoulder * -1];
        const free = this.freeDistance(start, back, wantArm + 0.4);
        const limit = Math.max(0.7, free - 0.4);
        // in at once, out slowly
        if (limit < this.arm) this.arm = limit; else this.arm += (Math.min(limit, wantArm) - this.arm) * (1 - Math.exp(-3 * dt));
        this.arm = Math.min(this.arm, wantArm);
        let px = start[0] + back[0] * this.arm, py = start[1] + back[1] * this.arm, pz = start[2] + back[2] * this.arm;
        py = Math.max(0.25, py);
        // look at a point ahead of the hero: a good part of the screen stays free for the fight
        const ahead = locked ? 0 : 0;
        let tx = this.pivot[0] + side[0] * shoulder * -0.4 + sy * ahead, ty = this.pivot[1] - 0.12, tz = this.pivot[2] + side[2] * shoulder * -0.4 + cy * ahead;
        if (locked) {
            // aim between the hero and the enemy so that both are in view
            tx += (locked.x - tx) * 0.22;
            tz += (locked.z - tz) * 0.22;
        }
        this.lookAt = [tx, ty, tz];
        // shake: noise made of sines of the frame count, scaled by the impacts
        const sh = game.shake;
        if (sh > 0.001) {
            const f = game.frame;
            const a = sh * sh * 0.32;
            px += Math.sin(f * 2.1) * a * side[0] + Math.sin(f * 3.7) * a * 0.4;
            py += Math.sin(f * 2.9 + 1) * a;
            pz += Math.sin(f * 2.1) * a * side[2] + Math.cos(f * 3.3) * a * 0.4;
            tx += Math.sin(f * 4.1 + 2) * a * 0.5;
            ty += Math.sin(f * 3.1 + 5) * a * 0.5;
        }
        this.position[0] = px; this.position[1] = py; this.position[2] = pz;
        this.target[0] = tx; this.target[1] = ty; this.target[2] = tz;
        this.kick = sh;
    }

    /** How far from `o` along `d` nothing is in the way: the static world by physics rays, the standing props by their boxes. */
    private freeDistance(o: V3, d: V3, max: number): number {
        let best = max;
        const hit = this.game.physics.raycast(o, d, max, { layerMask: STATIC_MASK });
        if (hit) best = Math.min(best, hit.distance);
        this.game.props.forEach((p, i) => {
            if (p.broken) return;
            const spec = PROPS[i]!;
            const t = rayBox(o, d, [spec.position[0] - spec.half[0], spec.position[1] - spec.half[1], spec.position[2] - spec.half[2]],
                [spec.position[0] + spec.half[0], spec.position[1] + spec.half[1], spec.position[2] + spec.half[2]]);
            if (t < best) best = t;
        });
        return best;
    }

    /** Where the camera is looking, as a unit vector (for the audio listener and the compass). */
    get forward(): V3 {
        const dx = this.target[0] - this.position[0], dy = this.target[1] - this.position[1], dz = this.target[2] - this.position[2];
        const l = Math.hypot(dx, dy, dz) || 1;
        return [dx / l, dy / l, dz / l];
    }

    get shaking(): number { return this.kick; }
}
