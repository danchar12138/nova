// The moving parts of the picture: the hunter (a procedural humanoid driven by motion matching) and its floating lantern, the three kinds of
// shadow creatures, bolts, pickups, the shards with their beams and attunement discs, and the extraction gate. A Stage shows one Game;
// `update` copies the game state into the scene every frame.
import {
    Color, CylinderGeometry, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PlaneGeometry, PointLight, Quaternion, RingGeometry,
    Scene, SphereGeometry, TorusGeometry, Vector3, CharacterController, ClothMaterial, SkinMaterial, createCape, createHumanoid, humanoidMotionDatabase,
    bakeTexture, lathe, mergeGeometries, noise, sdf, sdfToGeometry, type Renderer, type Humanoid, type BufferGeometry, type PerspectiveCamera,
} from "nova";
import { ATTUNE_RADIUS, EXTRACTION_RADIUS, type Enemy, type Game, type GameEvent } from "./game";
import { Fx } from "./fx";
import { rotateX } from "./geo";
import { buildScenery, type Scenery } from "./props";
import type { World } from "./world";

const UP = new Vector3(0, 1, 0);
const CAPACITY = 72;

/** An InstancedMesh whose first `count` instances are written every frame. */
class Pool {
    readonly mesh: InstancedMesh;
    private n = 0;
    private readonly m = new Matrix4();
    private readonly q = new Quaternion();
    private readonly s = new Vector3();
    private readonly p = new Vector3();
    constructor(geometry: BufferGeometry, material: MeshStandardMaterial, parent: Group, shadow = true, capacity = CAPACITY) {
        this.mesh = new InstancedMesh(geometry, material, capacity);
        this.mesh.traced = false;
        this.mesh.castShadow = shadow;
        this.mesh.receiveShadow = false;
        this.mesh.visible = false;
        this.mesh.count = 0;
        parent.add(this.mesh);
    }
    begin(): void { this.n = 0; }
    add(x: number, y: number, z: number, yaw: number, sx: number, sy = sx, sz = sx, pitch = 0): void {
        if (this.n >= this.mesh.instanceMatrix.length / 16) return;
        this.q.setFromAxisAngle(UP, yaw);
        if (pitch !== 0) { const pq = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), pitch); this.q.multiply(pq); }
        this.p.set(x, y, z);
        this.s.set(sx, sy, sz);
        this.m.compose(this.p, this.q, this.s);
        this.mesh.setMatrixAt(this.n++, this.m);
    }
    end(): void {
        this.mesh.count = this.n;
        this.mesh.visible = this.n > 0;
        this.mesh.instanceMatrixNeedsUpdate = true;
    }
}

interface ShardView {
    group: Group;
    crystal: Mesh;
    crystalMat: MeshStandardMaterial;
    beam: Mesh;
    beamMat: MeshStandardMaterial;
    disc: Mesh;
    discMat: MeshStandardMaterial;
    ring: Mesh;
    ringMat: MeshStandardMaterial;
}

const emissive = (color: number, intensity: number, base = 0x0a0a12, roughness = 0.4): MeshStandardMaterial =>
    new MeshStandardMaterial({ color: new Color(base), emissive: new Color(color), emissiveIntensity: intensity, roughness });

export class Stage {
    readonly group = new Group();
    readonly scenery: Scenery;
    readonly fx: Fx;
    readonly hero: Humanoid;
    /** Screen shake strength 0..1 (the camera reads it). */
    shake = 0;
    /** The lantern's position (the muzzle and the light). */
    readonly lantern = new Vector3();
    private readonly controller: CharacterController;
    private readonly lanternGroup = new Group();
    private readonly lanternLight: PointLight;
    private readonly shardLights: PointLight[] = [];
    private readonly shardViews: ShardView[] = [];
    private readonly gatePortal: Mesh;
    private readonly gatePortalMat: MeshStandardMaterial;
    private readonly gateRing: Mesh;
    private readonly gateRingMat: MeshStandardMaterial;
    private readonly gateDisc: Mesh;
    private readonly gateDiscMat: MeshStandardMaterial;
    private readonly gateLight: PointLight;
    private readonly wisps: Pool; private readonly brutes: Pool; private readonly bruteEyes: Pool; private readonly spitters: Pool; private readonly spitterCores: Pool;
    private readonly bolts: Pool; private readonly enemyBolts: Pool; private readonly hearts: Pool; private readonly powers: Pool;
    private readonly cape: ReturnType<typeof createCape>;
    private heading = 0;
    private t = 0;
    private readonly world: World;

    constructor(readonly renderer: Renderer, readonly scene: Scene, fx: Fx, world: World) {
        this.world = world;
        this.fx = fx;
        this.scenery = buildScenery(world);
        this.group.add(this.scenery.group);
        scene.add(this.group);
        this.group.add(fx.group);

        // ---- the hunter
        this.hero = createHumanoid({
            skin: new SkinMaterial(), shirt: new ClothMaterial({ baseColor: new Color(0.1, 0.32, 0.36) }), trousers: new MeshStandardMaterial({ color: new Color(0.07, 0.08, 0.12), roughness: 0.8 }),
            shoes: new MeshStandardMaterial({ color: new Color(0.12, 0.08, 0.06), roughness: 0.7 }),
        });
        this.group.add(this.hero.root);
        this.controller = new CharacterController(this.hero, humanoidMotionDatabase(this.hero), { position: [world.spawn.x, world.spawn.z], heading: 0 });
        this.cape = createCape(this.hero, { material: new ClothMaterial({ baseColor: new Color(0.55, 0.12, 0.1), side: DoubleSide } as never) });
        this.group.add(this.cape.mesh);

        // the lantern gun: a glowing core in a metal cage that floats beside the hunter and points where the hunter aims
        const body = new Mesh(rotateX(new CylinderGeometry(0.1, 0.13, 0.5, 10), Math.PI / 2), new MeshStandardMaterial({ color: 0x2a2a30, metalness: 0.9, roughness: 0.3 }));
        const core = new Mesh(new SphereGeometry(0.15, 16, 10), emissive(0xffc070, 6, 0x201008));
        core.position.z = 0.02;
        this.lanternGroup.add(body, core);
        this.lanternLight = new PointLight(0xffb868, 28, 20);
        this.lanternGroup.add(this.lanternLight);
        this.group.add(this.lanternGroup);

        // ---- shards
        const crystalGeo = new SphereGeometry(0.5, 6, 3).scale(0.7, 1.5, 0.7);
        const beamGeo = new CylinderGeometry(0.09, 0.28, 70, 10, 1, true).translate(0, 35, 0);
        const discGeo = new RingGeometry(0.02, 1, 64);
        const ringGeo = new RingGeometry(ATTUNE_RADIUS - 0.12, ATTUNE_RADIUS, 96);
        for (const s of world.shards) {
            const group = new Group();
            group.position.set(s.x, s.y, s.z);
            const crystalMat = emissive(0x55e8ff, 3, 0x103038, 0.15);
            const crystal = new Mesh(crystalGeo, crystalMat);
            crystal.position.y = 2.25;
            crystal.castShadow = true;
            const beamMat = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0.3, 0.85, 1), emissiveIntensity: 2.2, transparent: true, opacity: 0.2, depthWrite: false, side: DoubleSide });
            const beam = new Mesh(beamGeo, beamMat);
            const discMat = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0.4, 1, 1), emissiveIntensity: 0.9, transparent: true, opacity: 0.35, depthWrite: false, side: DoubleSide });
            const disc = new Mesh(discGeo, discMat);
            disc.rotation.x = -Math.PI / 2;
            disc.position.y = 0.3;
            const ringMat = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0.4, 0.9, 1), emissiveIntensity: 2.5, transparent: true, opacity: 0.6, depthWrite: false });
            const ring = new Mesh(ringGeo, ringMat);
            ring.rotation.x = -Math.PI / 2;
            ring.position.y = 0.28;
            group.add(crystal, beam, disc, ring);
            this.group.add(group);
            this.shardViews.push({ group, crystal, crystalMat, beam, beamMat, disc, discMat, ring, ringMat });
        }
        for (let i = 0; i < 3; i++) {
            const l = new PointLight(0x55d8ff, 0, 18);
            this.group.add(l);
            this.shardLights.push(l);
        }

        // ---- the gate
        const g = world.extraction;
        const portalTex = bakeTexture(256, 256, (u, v) => {
            const x = u - 0.5, y = v - 0.5, r = Math.hypot(x, y) * 2, a = Math.atan2(y, x);
            const swirl = noise.fbm2(Math.cos(a + r * 3) * (1 + r) * 1.6, Math.sin(a + r * 3) * (1 + r) * 1.6, { seed: 5, octaves: 3 }) * 0.5 + 0.5;
            const k = Math.max(0, 1 - r) * (0.35 + 0.9 * swirl);
            return [0.25 * k, 0.8 * k, 1.0 * k, Math.min(1, k * 1.6)];
        }, { wrap: "clamp" });
        this.gatePortalMat = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(1, 1, 1), emissiveMap: portalTex, map: null, emissiveIntensity: 1.5, transparent: true, opacity: 0.85, depthWrite: false, side: DoubleSide });
        this.gatePortal = new Mesh(new PlaneGeometry(8.4, 3.4), this.gatePortalMat);
        const gatePillar = world.pillars.find((p) => p.variant === 3)!;
        const gateYaw = -Math.atan2(gatePillar.z - g.z, gatePillar.x - g.x);
        this.gatePortal.position.set(g.x, g.y + 1.95, g.z);
        this.gatePortal.rotation.y = gateYaw;
        this.gatePortal.visible = false;
        this.gateRingMat = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0.3, 0.9, 1), emissiveIntensity: 0.6, transparent: true, opacity: 0.5, depthWrite: false });
        this.gateRing = new Mesh(new RingGeometry(EXTRACTION_RADIUS - 0.15, EXTRACTION_RADIUS, 96), this.gateRingMat);
        this.gateRing.rotation.x = -Math.PI / 2;
        this.gateRing.position.set(g.x, g.y + 0.28, g.z);
        this.gateDiscMat = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0.5, 1, 0.9), emissiveIntensity: 1.1, transparent: true, opacity: 0.35, depthWrite: false, side: DoubleSide });
        this.gateDisc = new Mesh(new RingGeometry(0.02, 1, 64), this.gateDiscMat);
        this.gateDisc.rotation.x = -Math.PI / 2;
        this.gateDisc.position.set(g.x, g.y + 0.3, g.z);
        this.gateDisc.visible = false;
        this.gateLight = new PointLight(0x66ddff, 0, 30);
        this.gateLight.position.set(g.x, g.y + 3, g.z);
        this.group.add(this.gatePortal, this.gateRing, this.gateDisc, this.gateLight);

        // ---- creatures
        const wispGeo = mergeGeometries([
            new SphereGeometry(0.42, 14, 10),
            ...[0, 1, 2, 3, 4].map((i) => {
                const a = (i / 5) * Math.PI * 2;
                const cone = rotateX(new CylinderGeometry(0.0, 0.14, 0.7, 6), -Math.PI / 2);   // along -z
                cone.translate(Math.cos(a) * 0.17, Math.sin(a) * 0.17, -0.55);
                return cone;
            }),
        ]);
        this.wisps = new Pool(wispGeo, emissive(0xa84dff, 5, 0x180828, 0.35), this.group);
        const bruteShape = sdf.displace(
            sdf.smoothUnion(sdf.smoothUnion(sdf.translate(sdf.ellipsoid(0.85, 1.05, 0.75), 0, 1.35, 0), sdf.translate(sdf.sphere(0.42), 0, 2.45, 0.15), 0.35),
                sdf.smoothUnion(sdf.translate(sdf.sphere(0.5), 1.0, 1.9, 0), sdf.translate(sdf.sphere(0.5), -1.0, 1.9, 0), 0.2), 0.45),
            (x, y, z) => noise.perlin3(x * 2.2, y * 2.2, z * 2.2, 5) * 0.12);
        const bruteGeo = sdfToGeometry(bruteShape, { min: [-1.9, 0.0, -1.5], max: [1.9, 3.1, 1.5], resolution: 40 });
        this.brutes = new Pool(bruteGeo, new MeshStandardMaterial({ color: new Color(0.08, 0.07, 0.11), roughness: 0.6, metalness: 0.2, emissive: new Color(0.35, 0.05, 0.02), emissiveIntensity: 0.6 }), this.group);
        this.bruteEyes = new Pool(mergeGeometries([new SphereGeometry(0.09, 8, 6).translate(0.17, 2.5, 0.52), new SphereGeometry(0.09, 8, 6).translate(-0.17, 2.5, 0.52)]), emissive(0xff6a20, 18, 0x200800), this.group, false, 24);
        const spitterGeo = mergeGeometries([lathe([[0.0, 0], [0.32, 0.4], [0.5, 1.1], [0.22, 1.9], [0.0, 2.4]], 10), rotateX(new TorusGeometry(0.7, 0.05, 6, 24), Math.PI / 2).translate(0, 1.0, 0)]);
        this.spitters = new Pool(spitterGeo, new MeshStandardMaterial({ color: new Color(0.06, 0.14, 0.1), roughness: 0.4, metalness: 0.4, emissive: new Color(0.1, 0.5, 0.2), emissiveIntensity: 0.8 }), this.group, true, 40);
        this.spitterCores = new Pool(new SphereGeometry(0.2, 12, 8), emissive(0x7dff5a, 12, 0x082008), this.group, false, 40);

        const boltGeo = new SphereGeometry(0.14, 10, 8);
        this.bolts = new Pool(boltGeo, emissive(0x6ff2ff, 30, 0x0a2028), this.group, false, 160);
        this.enemyBolts = new Pool(boltGeo, emissive(0xb5ff4a, 22, 0x102008), this.group, false, 60);
        this.hearts = new Pool(new SphereGeometry(0.28, 4, 2).scale(0.9, 1.3, 0.9), emissive(0xff5a8a, 9, 0x200810), this.group, false, 24);
        this.powers = new Pool(new SphereGeometry(0.3, 6, 3), emissive(0xffd24a, 10, 0x201808), this.group, false, 24);
    }

    // ---- per frame ---------------------------------------------------------------------------------------------------------------

    update(g: Game, dt: number, camera: PerspectiveCamera, hud: { exposure?: number } = {}): void {
        void hud;
        this.t += dt;
        const t = this.t, world = this.world;
        this.fx.update(dt);
        this.shake = Math.max(0, this.shake - dt * 2.2);

        // ---- the hunter
        const gy = world.height(g.x, g.z);
        this.controller.position = [g.x, g.z];
        this.controller.setInput([g.vx, g.vz]);
        if (g.moving || g.dashT > 0) this.heading = this.controller.heading;
        this.controller.update(dt);
        // standing still: turn toward the aim direction
        if (!g.moving && g.dashT === 0) {
            let d = g.aim - this.controller.heading;
            d = Math.atan2(Math.sin(d), Math.cos(d));
            this.controller.heading += d * Math.min(1, 9 * dt);
        }
        this.controller.position = [g.x, g.z];
        this.hero.root.position.set(g.x, gy, g.z);
        this.hero.root.rotation.y = this.controller.heading;
        this.cape.update(dt);

        const side = g.aim + Math.PI / 2;
        this.lantern.set(g.x + Math.sin(side) * 0.75, gy + 1.75 + Math.sin(t * 2.6) * 0.07, g.z + Math.cos(side) * 0.75);
        this.lanternGroup.position.copy(this.lantern);
        this.lanternGroup.rotation.y = g.aim;
        this.lanternLight.intensity = (g.hurtFlash > 0 ? 14 : 28) * (0.92 + 0.08 * Math.sin(t * 13)) * (g.power > 0 ? 1.4 : 1);
        this.lanternLight.color.setRGB(g.hurtFlash > 0 ? 1 : 1, g.hurtFlash > 0 ? 0.3 : 0.72, g.hurtFlash > 0 ? 0.2 : 0.41);

        // ---- shards
        const nearest: { i: number; d: number }[] = [];
        this.shardViews.forEach((v, i) => {
            const taken = g.shardsTaken[i]!;
            const s = world.shards[i]!;
            const p = g.attune[i]!;
            v.crystal.visible = !taken;
            v.beam.visible = !taken;
            v.disc.visible = !taken && p > 0.001;
            v.ring.visible = !taken;
            if (taken) return;
            v.crystal.position.y = 2.25 + Math.sin(t * 1.7 + i) * 0.14 + p * 0.5;
            v.crystal.rotation.y = t * (0.8 + 4 * p);
            const k = 1 + p * 0.35 + Math.sin(t * 5 + i) * 0.03 * (1 + p * 4);
            v.crystal.scale.set(k, k, k);
            v.crystalMat.emissiveIntensity = 3 + 12 * p;
            v.beamMat.emissiveIntensity = 1.4 + 3 * p;
            v.disc.scale.set(ATTUNE_RADIUS * p, ATTUNE_RADIUS * p, 1);
            v.ringMat.emissiveIntensity = 1.5 + 2.5 * (g.attuning === i ? 1 : 0) + Math.sin(t * 3 + i) * 0.4;
            nearest.push({ i, d: Math.hypot(s.x - g.x, s.z - g.z) });
        });
        nearest.sort((a, b) => a.d - b.d);
        this.shardLights.forEach((l, k) => {
            const n = nearest[k];
            if (!n) { l.intensity = 0; return; }
            const s = world.shards[n.i]!;
            l.position.set(s.x, s.y + 2.6, s.z);
            l.intensity = (25 + 160 * g.attune[n.i]!) * (1 - Math.min(0.7, n.d / 120));
        });

        // ---- the gate
        const ex = world.extraction;
        this.gatePortal.visible = g.extractionOpen;
        this.gateDisc.visible = g.extractionOpen && g.charge > 0.001;
        this.gateRingMat.emissiveIntensity = g.extractionOpen ? 3 + Math.sin(t * 4) * 0.8 : 0.6;
        if (g.extractionOpen) {
            const pulse = 0.85 + 0.15 * Math.sin(t * 3);
            this.gatePortalMat.emissiveIntensity = (1.4 + 2.2 * g.charge) * pulse;
            this.gatePortal.scale.set(1 + 0.04 * Math.sin(t * 2), 1, 1);
            this.gateLight.intensity = 150 + 350 * g.charge;
            this.gateDisc.scale.set(EXTRACTION_RADIUS * g.charge, EXTRACTION_RADIUS * g.charge, 1);
        } else this.gateLight.intensity = 0;
        void ex;

        // ---- creatures
        this.wisps.begin(); this.brutes.begin(); this.bruteEyes.begin(); this.spitters.begin(); this.spitterCores.begin();
        for (const e of g.enemies) this.placeEnemy(e, t, g);
        this.wisps.end(); this.brutes.end(); this.bruteEyes.end(); this.spitters.end(); this.spitterCores.end();

        this.bolts.begin(); this.enemyBolts.begin();
        for (const b of g.bolts) {
            const h = world.height(b.x, b.z) + (b.friendly ? 1.45 : 1.2);
            const yaw = Math.atan2(b.vx, b.vz);
            (b.friendly ? this.bolts : this.enemyBolts).add(b.x, h, b.z, yaw, b.friendly ? 1 : 1.5, b.friendly ? 1 : 1.5, b.friendly ? 4.2 : 2.5);
        }
        this.bolts.end(); this.enemyBolts.end();

        this.hearts.begin(); this.powers.begin();
        for (const p of g.pickups) {
            const h = world.height(p.x, p.z) + 0.9 + Math.sin(t * 3 + p.id) * 0.15;
            (p.kind === "heart" ? this.hearts : this.powers).add(p.x, h, p.z, t * 2 + p.id, 1);
        }
        this.hearts.end(); this.powers.end();

        // fireflies stay around the player
        this.fx.followFireflies(g.x, gy, g.z);
        void camera;
    }

    private placeEnemy(e: Enemy, t: number, g: Game): void {
        const gy = this.world.height(e.x, e.z);
        const face = Math.atan2(g.x - e.x, g.z - e.z);
        const flash = 1 + e.flash * 3;
        if (e.kind === "wisp") {
            const yaw = Math.atan2(e.vx + e.kx * 0.2, e.vz + e.kz * 0.2);
            this.wisps.add(e.x, gy + 0.95 + Math.sin(t * 5 + e.id) * 0.18, e.z, yaw, flash, flash, flash);
        } else if (e.kind === "brute") {
            const k = 1 + Math.sin(t * 6 + e.id) * 0.03;
            this.brutes.add(e.x, gy, e.z, face, 1 * k * flash, 1 / k * flash, 1 * k * flash);
            this.bruteEyes.add(e.x, gy, e.z, face, 1 * k, 1 / k, 1 * k);
        } else {
            const bob = Math.sin(t * 2.4 + e.id) * 0.15;
            this.spitters.add(e.x, gy + 0.8 + bob, e.z, t * 1.2 + e.id, flash, flash, flash);
            const charge = e.cd < 0.5 ? 1 + (0.5 - e.cd) * 3 : 1;
            this.spitterCores.add(e.x, gy + 2.0 + bob, e.z, 0, charge, charge, charge);
        }
    }

    // ---- events: effects ---------------------------------------------------------------------------------------------------------

    onEvent(e: GameEvent, g: Game): void {
        const y = this.world.height(e.x, e.z);
        const fx = this.fx;
        switch (e.type) {
            case "shot":
                fx.burst({ x: this.lantern.x + Math.sin(g.aim) * 0.4, y: this.lantern.y, z: this.lantern.z + Math.cos(g.aim) * 0.4, count: 4, color: [3, 9, 12, 1], speed: [1.5, 4], life: [0.1, 0.22], size: [0.05, 0.01], gravity: 0, dir: [Math.sin(g.aim), 0.1, Math.cos(g.aim)], spread: 30 });
                break;
            case "hit":
                fx.burst({ x: e.x, y: y + 1.2, z: e.z, count: 10, color: [14, 7, 2.5, 1], speed: [3, 8], life: [0.15, 0.35], size: [0.05, 0.01], gravity: 10, streak: 0.04 });
                break;
            case "kill": {
                const big = e.kind === "brute", spit = e.kind === "spitter";
                fx.burst({ x: e.x, y: y + (big ? 1.5 : 1), z: e.z, count: big ? 220 : 60, color: spit ? [1.5, 8, 1.2, 1] : big ? [9, 2.6, 0.8, 1] : [5, 1.2, 9, 1], speed: big ? [3, 12] : [2, 7], life: [0.5, 1.1], size: [big ? 0.14 : 0.1, 0.02], gravity: 5, streak: 0.03, radius: big ? 0.8 : 0.3 });
                if (big) { fx.ring(e.x, y, e.z, 5, 0.5, [1, 0.45, 0.2], 5); this.shake = Math.max(this.shake, 0.45); }
                break;
            }
            case "hurt":
                fx.burst({ x: g.x, y: this.world.height(g.x, g.z) + 1.2, z: g.z, count: 40, color: [10, 1.4, 0.8, 1], speed: [2, 7], life: [0.3, 0.7], size: [0.07, 0.02], gravity: 8, streak: 0.04 });
                this.shake = Math.max(this.shake, 0.6);
                break;
            case "dash":
                fx.burst({ x: g.x, y: this.world.height(g.x, g.z) + 0.2, z: g.z, count: 40, color: [0.9, 0.95, 1.1, 0.5], end: [0.5, 0.55, 0.6, 0], speed: [0.5, 2.5], life: [0.4, 0.9], size: [0.3, 0.9], gravity: -0.3, drag: 2, radius: 0.5 });
                break;
            case "nova":
                fx.ring(g.x, this.world.height(g.x, g.z), g.z, 8, 0.55, [0.4, 1, 1], 8);
                fx.burst({ x: g.x, y: this.world.height(g.x, g.z) + 0.6, z: g.z, count: 600, color: [3, 11, 14, 1], speed: [9, 16], life: [0.3, 0.6], size: [0.09, 0.02], gravity: 0, drag: 2.5, streak: 0.05, radius: 0.4 });
                this.shake = Math.max(this.shake, 0.7);
                break;
            case "attune":
                fx.ring(e.x, y, e.z, ATTUNE_RADIUS + 0.2, 0.8, [1, 0.8, 0.35], 5);
                break;
            case "shard":
                fx.ring(e.x, y, e.z, 12, 0.9, [1, 0.9, 0.5], 8);
                fx.burst({ x: e.x, y: y + 2.2, z: e.z, count: 500, color: [10, 8, 3.5, 1], speed: [3, 14], life: [0.8, 1.8], size: [0.12, 0.02], gravity: 2, streak: 0.03, radius: 0.6 });
                this.shake = Math.max(this.shake, 0.5);
                break;
            case "pickup":
                fx.ring(e.x, y, e.z, 2.4, 0.4, e.kind === "heart" ? [1, 0.4, 0.6] : [1, 0.85, 0.3], 6);
                fx.burst({ x: e.x, y: y + 1, z: e.z, count: 30, color: e.kind === "heart" ? [10, 2, 4, 1] : [10, 8, 2, 1], speed: [1, 5], life: [0.4, 0.9], size: [0.08, 0.02], gravity: -1, radius: 0.3 });
                break;
            case "impact":
                fx.burst({ x: e.x, y: y + 1.3, z: e.z, count: 12, color: e.kind === "player" ? [10, 1.4, 0.8, 1] : [8, 5, 2, 1], speed: [2, 6], life: [0.2, 0.5], size: [0.05, 0.01], gravity: 9, streak: 0.04 });
                break;
            case "explode":
                fx.burst({ x: e.x, y: y + 1, z: e.z, count: 90, color: e.kind === "brute" ? [10, 3, 1, 1] : [6, 1.5, 10, 1], speed: [3, 9], life: [0.4, 0.9], size: [0.12, 0.02], gravity: 4, radius: 0.4 });
                break;
            case "spawn":
                fx.burst({ x: e.x, y: y + 0.2, z: e.z, count: 14, color: [2.5, 0.5, 4, 0.9], speed: [0.5, 3], life: [0.5, 1.0], size: [0.1, 0.02], gravity: -2, radius: 0.6, dir: [0, 1, 0], spread: 40 });
                break;
            case "drop":
                fx.burst({ x: e.x, y: y + 0.6, z: e.z, count: 14, color: e.kind === "heart" ? [9, 2, 4, 1] : [9, 7, 2, 1], speed: [1, 3], life: [0.4, 0.8], size: [0.07, 0.02], gravity: -1 });
                break;
            case "open": {
                fx.ring(e.x, y, e.z, 14, 1.4, [0.4, 0.9, 1], 8);
                fx.burst({ x: e.x, y: y + 3, z: e.z, count: 700, color: [3, 9, 14, 1], speed: [4, 16], life: [1, 2], size: [0.12, 0.02], gravity: -1, radius: 3 });
                this.shake = Math.max(this.shake, 0.6);
                break;
            }
            case "win":
                fx.ring(g.x, y, g.z, 18, 1.5, [1, 0.95, 0.6], 8);
                fx.burst({ x: g.x, y: y + 1.5, z: g.z, count: 800, color: [12, 9, 4, 1], speed: [4, 18], life: [1, 2.4], size: [0.14, 0.02], gravity: -1.5, radius: 1 });
                break;
            case "lose":
                fx.burst({ x: g.x, y: y + 1.2, z: g.z, count: 300, color: [8, 1.2, 1, 1], speed: [2, 12], life: [0.6, 1.5], size: [0.12, 0.02], gravity: 3, radius: 0.6 });
                break;
            case "ready":
                break;
        }
    }

    /** Light and mood that follow the progress of the round (0..1): the lantern glows warmer as the dusk deepens. */
    dispose(): void {
        this.group.remove(this.fx.group);
        this.scene.remove(this.group);
        this.scenery.dispose();
        this.hero.dispose();
    }
}
