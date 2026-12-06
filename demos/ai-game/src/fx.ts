// Visual effects: GPU particle bursts (sparks, embers, motes), expanding shock rings and the ambient fireflies. Particle systems are
// screen-space effects added to `renderer.effects`; a system can start only one burst per frame, so bursts take turns in a small pool.
import {
    Color, Group, Mesh, MeshStandardMaterial, ParticleSystem, RingGeometry, type Renderer,
} from "nova";

type V4 = [number, number, number, number];

export interface BurstSpec {
    x: number; y: number; z: number;
    count: number;
    /** Radiance (can be far above 1: it glows) at birth and at death. */
    color: V4; end?: V4;
    speed?: [number, number];
    life?: [number, number];
    size?: [number, number];
    spread?: number;
    dir?: [number, number, number];
    gravity?: number;
    streak?: number;
    drag?: number;
    radius?: number;
    buoyancy?: number;
}

const POOL = 6;

export class Fx {
    private readonly bursts: ParticleSystem[] = [];
    private readonly usedFrame: number[] = [];
    private frame = 0;
    private readonly rings: { mesh: Mesh; material: MeshStandardMaterial; t: number; life: number; radius: number; active: boolean }[] = [];
    readonly group = new Group();
    private readonly fireflies: ParticleSystem;

    constructor(renderer: Renderer) {
        for (let i = 0; i < POOL; i++) {
            const s = new ParticleSystem({ name: `burst-${i}`, capacity: 2500, rate: 0, shape: "sphere", size: [0.2, 0, 0], softDistance: 0.1, maxRadius: 14 });
            renderer.effects.add(s);
            this.bursts.push(s);
            this.usedFrame.push(-1);
        }
        this.fireflies = new ParticleSystem({
            name: "fireflies", capacity: 900, rate: 50, shape: "box", position: [0, 2, 0], size: [26, 3, 26], direction: [0, 1, 0], spread: 180, speed: [0.05, 0.35],
            lifetime: [5, 9], sizeStart: 0.07, sizeEnd: 0.04, sizeRandom: 0.5, colorStart: [1.6, 3.2, 0.6, 0.9], colorEnd: [0.5, 2.0, 0.4, 0],
            gravity: [0, 0, 0], buoyancy: 0.0, turbulence: { strength: 1.4, scale: 0.35, speed: 0.4 }, softDistance: 0.1, fadeIn: 0.3,
        });
        renderer.effects.add(this.fireflies);
        const geometry = new RingGeometry(0.93, 1.0, 64);
        for (let i = 0; i < 5; i++) {
            const material = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0.4, 1, 1), emissiveIntensity: 6, transparent: true, opacity: 0, depthWrite: false });
            const mesh = new Mesh(geometry, material);
            mesh.rotation.x = -Math.PI / 2;
            mesh.visible = false;
            this.group.add(mesh);
            this.rings.push({ mesh, material, t: 0, life: 1, radius: 1, active: false });
        }
    }

    /** Fireflies drift around the camera target. */
    followFireflies(x: number, y: number, z: number): void { this.fireflies.position = [x, y + 2, z]; }

    burst(spec: BurstSpec): void {
        for (let i = 0; i < POOL; i++) {
            if (this.usedFrame[i] === this.frame) continue;
            const s = this.bursts[i]!;
            this.usedFrame[i] = this.frame;
            s.position = [spec.x, spec.y, spec.z];
            s.size = [spec.radius ?? 0.2, 0, 0];
            s.direction = spec.dir ?? [0, 1, 0];
            s.spread = spec.spread ?? 180;
            s.speed = spec.speed ?? [2, 6];
            s.lifetime = spec.life ?? [0.4, 0.9];
            const sz = spec.size ?? [0.08, 0.02];
            s.sizeStart = sz[0];
            s.sizeEnd = sz[1];
            s.sizeRandom = 0.4;
            s.colorStart = spec.color;
            s.colorEnd = spec.end ?? [spec.color[0] * 0.2, spec.color[1] * 0.2, spec.color[2] * 0.2, 0];
            s.gravity = [0, -(spec.gravity ?? 6), 0];
            s.streak = spec.streak ?? 0;
            s.drag = spec.drag ?? 0.8;
            s.buoyancy = spec.buoyancy ?? 0;
            s.burst(spec.count);
            return;
        }
    }

    /** An expanding ring on the ground (nova blast, shard secured, pickup). */
    ring(x: number, y: number, z: number, radius: number, life: number, color: [number, number, number], intensity = 6): void {
        const r = this.rings.find((q) => !q.active) ?? this.rings[0]!;
        r.active = true;
        r.t = 0;
        r.life = life;
        r.radius = radius;
        r.mesh.position.set(x, y + 0.25, z);
        r.mesh.visible = true;
        r.material.emissive.setRGB(color[0], color[1], color[2]);
        r.material.emissiveIntensity = intensity;
    }

    update(dt: number): void {
        this.frame++;
        for (const r of this.rings) {
            if (!r.active) continue;
            r.t += dt;
            const k = r.t / r.life;
            if (k >= 1) { r.active = false; r.mesh.visible = false; continue; }
            const e = 1 - (1 - k) * (1 - k);
            r.mesh.scale.set(r.radius * e + 0.01, r.radius * e + 0.01, 1);
            r.material.opacity = (1 - k) * (1 - k);
        }
    }

    dispose(renderer: Renderer): void {
        for (const s of this.bursts) renderer.effects.remove(s.name);
        renderer.effects.remove(this.fireflies.name);
    }
}
