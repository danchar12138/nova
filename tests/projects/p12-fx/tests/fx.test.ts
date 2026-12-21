// CPU side of the P12 environment systems: Voronoi fracture, terrain height and chunk selection, vegetation placement.
import { createSpecies, legacySpecies, legacyStyle } from "../../../fixtures/vegetation";
import { InstancedMesh, Destructible, MeshStandardMaterial, Object3D, PerspectiveCamera, Physics, Terrain, Vegetation, Mesh, voronoiFracture } from "nova";
import { describe, expect, it } from "nova/test";

describe("fx", () => {
    it("requires authored species and never fills an empty project with stock assets", () => {
        const terrain = new Terrain({ size: 256 });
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
    it("voronoi fracture cuts a box into pieces whose volumes add up to the box", () => {
        const pieces = voronoiFracture([1, 0.5, 0.25], 14, 7);
        expect(pieces.length).toBeGreaterThan(8);
        const total = pieces.reduce((s, p) => s + p.volume, 0);
        expect(Math.abs(total - 8 * 1 * 0.5 * 0.25) < 0.02).toBe(true);
    });

    it("terrain heights are deterministic, the sea level is below the island and the edge sinks", () => {
        const a = new Terrain({ size: 2048, seed: 3 }), b = new Terrain({ size: 2048, seed: 3 });
        expect(a.heightAt(120, -340)).toBe(b.heightAt(120, -340));
        expect(a.heightAt(1000, 1000) < a.heightAt(0, 0) || a.heightAt(1000, 1000) < 0).toBe(true);
        const n = a.normalAt(100, 100);
        expect(Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) < 1e-5).toBe(true);
    });

    it("terrain builds finer chunks near the camera and a vegetation covers the ground around it", () => {
        const terrain = new Terrain({ size: 2048, seed: 3 });
        const camera = new PerspectiveCamera(60, 1, 0.5, 5000);
        camera.position.set(0, terrain.heightAt(0, 0) + 20, 0);
        terrain.update(camera);
        expect(terrain.stats.visible).toBeGreaterThan(10);
        const plants = new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain, seed: 5 });
        for (let i = 0; i < 12; i++) plants.update(camera, i / 60);
        expect(plants.instanceCount).toBeGreaterThan(100);
        const again = new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain, seed: 5 });
        for (let i = 0; i < 12; i++) again.update(camera, i / 60);
        expect(again.instanceCount).toBe(plants.instanceCount);
    });

    it("the drawn vegetation stays out of the ray tracing structures; ray proxies stand in for the nearest plants (ADR 0031)", () => {
        const terrain = new Terrain({ size: 1024, seed: 1 });
        const camera = new PerspectiveCamera(60, 1, 0.5, 5000);
        camera.position.set(0, terrain.heightAt(0, 0) + 20, 0);
        const meshes = (v: Vegetation): Mesh[] => { const out: Mesh[] = []; v.traverse((o) => { if (o instanceof Mesh) out.push(o); }); return out; };
        const v = new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain, seed: 5 });
        v.prewarm(camera);
        const drawn = meshes(v).filter((m) => !m.rayOnly), proxies = meshes(v).filter((m) => m.rayOnly);
        expect(drawn.every((m) => !m.traced)).toBe(true);
        expect(proxies.length).toBeGreaterThan(0);
        expect(proxies.every((m) => m.rayProxy && m.traced)).toBe(true);
        for (const m of proxies) expect((m as unknown as { count: number }).count).toBeLessThanOrEqual(1024);
        expect(proxies.some((m) => (m as unknown as { count: number }).count > 0)).toBe(true);
        expect(meshes(new Vegetation({ ...legacyStyle(), species: legacySpecies(), terrain, traced: false })).every((m) => !m.rayOnly)).toBe(true);
    });

    it("hand placed plants are always there and the ground can be any height function", () => {
        const flat = { height: { size: 100 }, heightAt: () => 0, normalAt: (): [number, number, number] => [0, 1, 0] };
        const camera = new PerspectiveCamera(60, 1, 0.5, 500);
        camera.position.set(0, 2, 10);
        const v = new Vegetation({ ...legacyStyle(), variation: false, terrain: flat, species: [createSpecies("broadleaf", { probability: 0 })], plants: [{ species: "broadleaf", x: 3, z: -4, scale: 1.2 }, { species: "broadleaf", x: -2, z: -6 }] });
        v.prewarm(camera);
        expect(v.instanceCount).toBe(2);
        const parts = v.children.filter((m): m is InstancedMesh => m instanceof InstancedMesh && m.count === 2);
        const drawn = parts.find(m => !m.rayOnly)!, proxy = parts.find(m => m.rayOnly)!;
        const initial = Array.from(proxy.instanceMatrix.slice(0, 32));
        expect(initial).toEqual(Array.from(drawn.instanceMatrix.slice(0, 32)));
        v.update(camera, 2);
        expect(JSON.stringify(initial) !== JSON.stringify(Array.from(proxy.instanceMatrix.slice(0, 32)))).toBe(true);
        expect(Array.from(proxy.instanceMatrix.slice(0, 32))).toEqual(Array.from(drawn.instanceMatrix.slice(0, 32)));
        v.wind.speed = 0;
        v.update(camera, 3);
        expect(proxy.instanceMatrix[4]).toBe(0);
        expect(drawn.instanceMatrix[4]).toBe(0);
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
