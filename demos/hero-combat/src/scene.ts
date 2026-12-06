// The arena: ground, walls, colonnade, braziers with fire and light, the dusk sky, fog and the post effects. Everything is built from code; the
// textures are baked from procedural patterns.
import {
    Atmosphere, BoxGeometry, Color, CylinderGeometry, DirectionalLight, Group, Mesh, MeshStandardMaterial, ParticleSystem, PlaneGeometry, PointLight,
    TorusGeometry, bakeTexture, patterns,
} from "nova";
import type { Renderer, Scene } from "nova";
import { ARENA_HALF, BRAZIERS, COLUMNS, SLABS } from "./level";

export interface World {
    /** Parent of the pieces of broken props. */
    debris: Group;
    sun: DirectionalLight;
    atmosphere: Atmosphere;
    braziers: Array<{ light: PointLight; flame: ParticleSystem; base: number }>;
    runes: MeshStandardMaterial;
    stone: MeshStandardMaterial;
    props: { crate: MeshStandardMaterial; pillar: MeshStandardMaterial; wall: MeshStandardMaterial };
}

type Face = "px" | "nx" | "py" | "ny" | "pz" | "nz";

/** A box whose texture coordinates are in tiles of `tile` metres (BoxGeometry has 0..1 on every face, which would stretch a pattern over a long wall). */
function tiledBox(w: number, h: number, d: number, tile: number): BoxGeometry {
    const g = new BoxGeometry(w, h, d);
    const uv = g.getAttribute("uv")!.array as Float32Array;
    const dims: Record<Face, [number, number]> = { px: [d, h], nx: [d, h], py: [w, d], ny: [w, d], pz: [w, h], nz: [w, h] };
    (["px", "nx", "py", "ny", "pz", "nz"] as Face[]).forEach((f, i) => {
        for (let k = 0; k < 4; k++) {
            uv[(i * 4 + k) * 2] *= dims[f][0] / tile;
            uv[(i * 4 + k) * 2 + 1] *= dims[f][1] / tile;
        }
    });
    return g;
}

const texture = (fn: (u: number, v: number) => [number, number, number]): ReturnType<typeof bakeTexture> => bakeTexture(256, 256, fn);

export function buildWorld(renderer: Renderer, scene: Scene): World {
    // ---- sky and light: a low sun at dusk
    const atmosphere = new Atmosphere();
    atmosphere.moonDirection = null;
    atmosphere.setSunElevation(22, 205);
    renderer.atmosphere = atmosphere;
    renderer.toneMappingExposure = atmosphere.suggestedExposure() * 1.25;
    const sun = new DirectionalLight(0xffeedd, 3.0);
    sun.castShadow = true;
    sun.shadow.distance = 70;
    scene.add(sun);
    atmosphere.sun = sun;
    renderer.fog.enabled = true;
    renderer.fog.density = 0.006;
    renderer.fog.heightFalloff = 0.16;
    renderer.fog.anisotropy = 0.6;
    renderer.fog.far = 90;

    // ---- materials
    const flagstone = new MeshStandardMaterial({ map: texture((u, v) => patterns.stone(u, v, { seed: 21, scale: 5, light: [0.5, 0.47, 0.43], dark: [0.28, 0.27, 0.26] })), roughness: 0.78 });
    const wallStone = new MeshStandardMaterial({ map: texture((u, v) => patterns.stone(u, v, { seed: 3, scale: 6, light: [0.46, 0.43, 0.4], dark: [0.26, 0.25, 0.24] })), roughness: 0.9 });
    const columnStone = new MeshStandardMaterial({ map: texture((u, v) => patterns.stone(u, v, { seed: 8, scale: 3, light: [0.62, 0.58, 0.52], dark: [0.4, 0.38, 0.35] })), roughness: 0.7 });
    const iron = new MeshStandardMaterial({ color: 0x2a2a2e, roughness: 0.45, metalness: 0.9 });
    const coals = new MeshStandardMaterial({ color: 0x1a0a04, emissive: new Color(1.0, 0.3, 0.05), emissiveIntensity: 6, roughness: 1 });
    const runes = new MeshStandardMaterial({ color: 0x050a10, emissive: new Color(0.2, 0.8, 1.0), emissiveIntensity: 5, roughness: 0.5 });
    const props = {
        crate: new MeshStandardMaterial({ map: texture((u, v) => patterns.planks(u, v, { seed: 5, planks: 5 })), roughness: 0.85 }),
        pillar: new MeshStandardMaterial({ map: texture((u, v) => patterns.stone(u, v, { seed: 12, scale: 4, light: [0.66, 0.62, 0.56], dark: [0.42, 0.4, 0.37] })), roughness: 0.8 }),
        wall: new MeshStandardMaterial({ map: texture((u, v) => patterns.bricks(u, v, { seed: 9, rows: 5, columns: 3, brick: [0.36, 0.3, 0.27], mortarColor: [0.5, 0.48, 0.44] })), roughness: 0.9 }),
    };

    // ---- ground: tiled flagstones, a darker circle in the middle with a glowing rune ring
    const floorGeo = new PlaneGeometry((ARENA_HALF + 1) * 2, (ARENA_HALF + 1) * 2);
    {
        const uv = floorGeo.getAttribute("uv")!.array as Float32Array;
        for (let i = 0; i < uv.length; i++) uv[i] *= ((ARENA_HALF + 1) * 2) / 4;
    }
    const floor = new Mesh(floorGeo, flagstone);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    floor.userData["navigable"] = false;
    scene.add(floor);
    for (const [r, h, mat] of [[7.4, 0.04, columnStone], [6.2, 0.07, flagstone]] as const) {
        const dais = new Mesh(new CylinderGeometry(r, r + 0.12, h, 64), mat);
        dais.position.set(0, h / 2, 0);
        dais.receiveShadow = true;
        dais.castShadow = false;
        scene.add(dais);
    }
    const ring = new Mesh(new TorusGeometry(5.4, 0.035, 8, 96), runes);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.085;
    scene.add(ring);
    const ring2 = new Mesh(new TorusGeometry(3.9, 0.025, 8, 96), runes);
    ring2.rotation.x = Math.PI / 2;
    ring2.position.y = 0.085;
    scene.add(ring2);

    // ---- perimeter walls (the first slab is the floor, drawn above)
    for (const s of SLABS.slice(1)) {
        const w = s.max[0] - s.min[0], h = s.max[1] - s.min[1], d = s.max[2] - s.min[2];
        const m = new Mesh(tiledBox(w, h, d, 3), wallStone);
        m.position.set((s.min[0] + s.max[0]) / 2, (s.min[1] + s.max[1]) / 2, (s.min[2] + s.max[2]) / 2);
        m.castShadow = true;
        m.receiveShadow = true;
        scene.add(m);
    }

    // ---- colonnade: columns with base and capital, and lintels along the four sides
    const shaft = (radius: number, height: number): CylinderGeometry => {
        const g = new CylinderGeometry(radius, radius * 1.06, height, 24);
        const uv = g.getAttribute("uv")!.array as Float32Array;
        for (let i = 0; i < uv.length; i += 2) { uv[i] *= 3; uv[i + 1] *= height / 2; }
        return g;
    };
    for (const c of COLUMNS) {
        const g = new Group();
        const s = new Mesh(shaft(c.radius, c.height), columnStone);
        s.position.y = c.height / 2;
        const base = new Mesh(tiledBox(c.radius * 2.7, 0.35, c.radius * 2.7, 1), columnStone);
        base.position.y = 0.175;
        const cap = new Mesh(tiledBox(c.radius * 2.9, 0.4, c.radius * 2.9, 1), columnStone);
        cap.position.y = c.height + 0.2;
        for (const m of [s, base, cap]) { m.castShadow = true; m.receiveShadow = true; g.add(m); }
        g.position.set(c.x, 0, c.z);
        scene.add(g);
    }
    const lintel = (x: number, z: number, w: number, d: number): void => {
        const m = new Mesh(tiledBox(w, 0.7, d, 2), columnStone);
        m.position.set(x, 6.75, z);
        m.castShadow = true;
        m.receiveShadow = true;
        scene.add(m);
    };
    lintel(-17, 0, 1.2, 30.8);
    lintel(17, 0, 1.2, 30.8);
    lintel(0, -17, 15.6, 1.2);
    lintel(0, 17, 15.6, 1.2);

    // ---- braziers: a stone pedestal, an iron bowl with coals, a light, flames
    const braziers: World["braziers"] = [];
    BRAZIERS.forEach((b, i) => {
        const ped = new Mesh(new CylinderGeometry(0.3, 0.38, 0.9, 16), columnStone);
        ped.position.set(b[0], 0.45, b[2]);
        ped.castShadow = ped.receiveShadow = true;
        scene.add(ped);
        const bowl = new Mesh(new CylinderGeometry(0.46, 0.26, 0.32, 20), iron);
        bowl.position.set(b[0], 1.06, b[2]);
        bowl.castShadow = true;
        scene.add(bowl);
        const fuel = new Mesh(new CylinderGeometry(0.4, 0.4, 0.04, 16), coals);
        fuel.position.set(b[0], 1.2, b[2]);
        scene.add(fuel);
        const light = new PointLight(0xff8a3a, 190, 24);
        light.position.set(b[0], 1.9, b[2]);
        light.radius = 0.25;
        light.castShadow = false;
        scene.add(light);
        const flame = new ParticleSystem({
            name: `flame ${i}`, capacity: 400, rate: 220, shape: "sphere", position: [b[0], 1.28, b[2]], size: [0.2, 0, 0], direction: [0, 1, 0], spread: 16, speed: [0.5, 1.3],
            lifetime: [0.45, 0.9], sizeStart: 0.3, sizeEnd: 0.07, sizeRandom: 0.4, colorStart: [7, 2.4, 0.35, 0.55], colorEnd: [0.7, 0.06, 0, 0], gravity: [0, 0, 0], buoyancy: 3.4, drag: 0.8,
            turbulence: { strength: 5, scale: 1.6, speed: 1.4 }, softDistance: 0.15, seed: 11 + i,
        });
        renderer.effects.add(flame);
        braziers.push({ light, flame, base: 190 });
    });

    // ---- quality: the arena is small, so two probe cascades and fewer rays do. (Dynamic resolution is off: with DLSS ray reconstruction it makes the validation layer report barrier errors.)
    renderer.gi.cascades = 2;
    renderer.gi.raysPerProbe = 48;
    renderer.ao.slices = 1;
    renderer.ao.steps = 6;
    renderer.rayTracedReflections = false;

    // ---- post: a little bloom for the fire and the sparks, a vignette
    const bloom = renderer.post.get("bloom") as unknown as { enabled: boolean; intensity: number; radius: number };
    Object.assign(bloom, { enabled: true, intensity: 0.05, radius: 0.7 });
    const vignette = renderer.post.get("vignette") as unknown as { enabled: boolean; intensity: number };
    Object.assign(vignette, { enabled: true, intensity: 0.5 });

    const debris = new Group();
    scene.add(debris);
    return { debris, sun, atmosphere, braziers, runes, stone: columnStone, props };
}
