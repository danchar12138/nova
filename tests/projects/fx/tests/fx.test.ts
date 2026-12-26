// CPU contracts of the environment systems: Voronoi fracture, terrain height and chunk selection, vegetation placement.
import { fs, WorldMaps, BoxGeometry, Weather, type VegetationSpecies, InstancedMesh, Destructible, MeshStandardMaterial, Object3D, PerspectiveCamera, Physics, Terrain, Vegetation, Mesh, voronoiFracture } from "nova";
import { describe, expect, it } from "nova/test";

function field(size: number): Terrain {
    return new Terrain({ size, heightAt: (x, z) => (x + z) / 256, albedo: () => [0, 0, 0] });
}
function sample(probability = 1): VegetationSpecies {
    const part = { near: new BoxGeometry(), material: new MeshStandardMaterial() };
    return { name: "sample", near: [part], far: part, spacing: 2, probability, maxHeight: 100, minNormalY: 0,
        clusterScale: 1, clusterThreshold: 0, scale: [1, 1], lodDistance: 32, maxDistance: 48, castShadow: true, windLean: 0.1, capacity: 2048 };
}

describe("fx", () => {
    it("blends explicit weather inputs and allows interrupted transitions", () => {
        const state = { coverage: 0, cloudType: 0, darkening: 0, rain: 0, snow: 0, wind: 0, sunlight: 0, turbidity: 0, fog: 0 };
        const w = new Weather(state);
        w.transitionTo({ ...state, wind: 6 }, 2); w.update(1);
        expect(w.state.wind).toBe(3);
        w.transitionTo(state, 1); w.update(1);
        expect(w.state.wind).toBe(0);
    });
    it("requires authored species and never fills an empty project with stock assets", () => {
        const terrain = field(256);
        const empty = new Vegetation({ terrain, species: [] });
        empty.prewarm(new PerspectiveCamera());
        expect(empty.children.length).toBe(0);
        let message = "";
        try {
            // @ts-expect-error A script that bypasses type checking must still fail explicitly.
            new Vegetation({ terrain });
        } catch (error) { message = String(error); }
        expect(message.includes("project-defined species")).toBe(true);
    });
    it("uses project density instead of inferred habitat", () => {
        const terrain = field(256), camera = new PerspectiveCamera();
        const make = (value: number) => new Vegetation({ terrain, species: [{ ...sample(), densityAt: () => value }] });
        const empty = make(0);
        empty.prewarm(camera);
        expect(empty.instanceCount).toBe(0);
        expect(() => make(NaN).prewarm(camera)).toThrow("densityAt");
    });
    it("reads the numeric field layout and rejects retired maps", () => {
        const bytes = new ArrayBuffer(16 + 11 * 9 * 4);
        const header = new Uint32Array(bytes, 0, 4);
        header.set([0x324d574e, 3, 0, 11]); new Float32Array(bytes)[2] = 2;
        for (let i = 0; i < 11; i++) new Float32Array(bytes, 16 + i * 36, 9).fill(i);
        const path = ".nova/grid.nwm";
        fs.writeFile(path, bytes);
        const grid = WorldMaps.load(path);
        expect(grid.size).toBe(4);
        expect(grid.sample("road", 0, 0)).toBe(6);
        expect(grid.sample("flowZ", 1, -1)).toBe(10);
        header[0] = 0x314d574e;
        fs.writeFile(path, bytes);
        expect(() => WorldMaps.load(path)).toThrow("NWM2");
    });
    it("voronoi fracture cuts a box into pieces whose volumes add up to the box", () => {
        const pieces = voronoiFracture([1, 0.5, 0.25], 14, 7);
        expect(pieces.length).toBeGreaterThan(8);
        const total = pieces.reduce((s, p) => s + p.volume, 0);
        expect(Math.abs(total - 8 * 1 * 0.5 * 0.25) < 0.02).toBe(true);
    });

    it("terrain heights are deterministic, normals and samples follow project inputs", () => {
        const a = field(2048), b = field(2048);
        expect(a.heightAt(120, -340)).toBe(b.heightAt(120, -340));
        expect(a.heightAt(1000, 1000)).toBe(2000 / 256);
        const n = a.normalAt(100, 100);
        expect(Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) < 1e-5).toBe(true);
    });

    it("terrain builds finer chunks near the camera and a vegetation covers the ground around it", () => {
        const terrain = field(2048);
        const camera = new PerspectiveCamera(60, 1, 0.5, 5000);
        camera.position.set(0, terrain.heightAt(0, 0) + 20, 0);
        terrain.update(camera);
        expect(terrain.stats.visible).toBeGreaterThan(10);
        const plants = new Vegetation({ species: [sample()], terrain, seed: 5 });
        for (let i = 0; i < 12; i++) plants.update(camera, i / 60);
        expect(plants.instanceCount).toBeGreaterThan(100);
        const again = new Vegetation({ species: [sample()], terrain, seed: 5 });
        for (let i = 0; i < 12; i++) again.update(camera, i / 60);
        expect(again.instanceCount).toBe(plants.instanceCount);
    });

    it("the drawn vegetation stays out of the ray tracing structures; ray proxies stand in for the nearest plants ", () => {
        const terrain = field(1024);
        const camera = new PerspectiveCamera(60, 1, 0.5, 5000);
        camera.position.set(0, terrain.heightAt(0, 0) + 20, 0);
        const meshes = (v: Vegetation): Mesh[] => { const out: Mesh[] = []; v.traverse((o) => { if (o instanceof Mesh) out.push(o); }); return out; };
        const v = new Vegetation({ species: [sample()], terrain, seed: 5 });
        v.prewarm(camera);
        const drawn = meshes(v).filter((m) => !m.rayOnly), proxies = meshes(v).filter((m) => m.rayOnly);
        expect(drawn.every((m) => !m.traced)).toBe(true);
        expect(proxies.length).toBeGreaterThan(0);
        expect(proxies.every((m) => m.rayProxy && m.traced)).toBe(true);
        for (const m of proxies) expect((m as unknown as { count: number }).count).toBeLessThanOrEqual(1024);
        expect(proxies.some((m) => (m as unknown as { count: number }).count > 0)).toBe(true);
        expect(meshes(new Vegetation({ species: [sample()], terrain, traced: false })).every((m) => !m.rayOnly)).toBe(true);
    });

    it("hand placed plants are always there and the ground can be any height function", () => {
        const flat = { height: { size: 100 }, heightAt: () => 0, normalAt: (): [number, number, number] => [0, 1, 0] };
        const camera = new PerspectiveCamera(60, 1, 0.5, 500);
        camera.position.set(0, 2, 10);
        const v = new Vegetation({ terrain: flat, species: [sample(0)], plants: [{ species: "sample", x: 3, z: -4, scale: 1.2 }, { species: "sample", x: -2, z: -6 }] });
        v.prewarm(camera);
        expect(v.instanceCount).toBe(2);
        const parts = v.children.filter((m): m is InstancedMesh => m instanceof InstancedMesh && m.count === 2);
        const drawn = parts.find(m => !m.rayOnly)!, proxy = parts.find(m => m.rayOnly)!;
        const initial = Array.from(proxy.instanceMatrix.slice(0, 32));
        expect(initial).toEqual(Array.from(drawn.instanceMatrix.slice(0, 32)));
        v.wind.speed = 5;
        v.update(camera, 2);
        expect(JSON.stringify(initial) !== JSON.stringify(Array.from(proxy.instanceMatrix.slice(0, 32)))).toBe(true);
        expect(Array.from(proxy.instanceMatrix.slice(0, 32))).toEqual(Array.from(drawn.instanceMatrix.slice(0, 32)));
        v.wind.speed = 0;
        v.update(camera, 3);
        expect(proxy.instanceMatrix[4]).toBe(0);
        expect(drawn.instanceMatrix[4]).toBe(0);
    });

    it("keeps plant keys across wind sorting, tile boundaries, LOD changes and budgeted ray proxies", () => {
        const camera = new PerspectiveCamera(), terrain = field(256);
        const v = new Vegetation({terrain,species:[{...sample(),windDistance:9,rayBudget:12}],seed:37});
        const known = new Map<string,number>();
        let shared = 0, checked = 0;
        for (const x of [0,8,17,24,0]) {
            camera.position.x = x; v.prewarm(camera);
            const current = new Map<number,string>();
            for (const ray of [false,true]) for (const mesh of v.children) {
                if (!(mesh instanceof InstancedMesh) || mesh.rayOnly !== ray) continue;
                for (let i = 0; i < mesh.count; i++) {
                    const key = mesh.instanceKeyAt(i), m = mesh.instanceMatrix, pos = `${m[16*i+12]},${m[16*i+14]}`;
                    if (ray) { expect(current.get(key)).toBe(pos); checked++; }
                    else {
                        if (known.has(pos)) { expect(key).toBe(known.get(pos)); shared++; }
                        expect(current.has(key)).toBe(false);
                        known.set(pos,key); current.set(key,pos);
                    }
                }
            }
        }
        expect(shared).toBeGreaterThan(1000); expect(checked).toBeGreaterThan(40);
    });

    it("a destructible breaks the same way for the same seed (no Math.random)", () => {
        const physics = new Physics({ gravity: [0, -9.81, 0], autoStep: false });
        const spin = (seed: number): string => {
            const wall = new Destructible({ physics, parent: new Object3D(), halfExtents: [1, 1, 0.2], pieces: 8, seed, material: new MeshStandardMaterial() });
            wall.shatter([0, 1, 1], 6);
            const out = JSON.stringify(wall.bodies.map((b) => b.state.angularVelocity));
            wall.dispose();
            return out;
        };
        const a = spin(5);
        Math.random();   // consuming the global generator in between must not matter
        expect(spin(5)).toBe(a);
        expect(spin(6)).not.toBe(a);
        physics.dispose();
    });
});
