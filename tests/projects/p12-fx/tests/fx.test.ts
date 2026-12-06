// CPU side of the P12 environment systems: Voronoi fracture, terrain height and chunk selection, vegetation placement.
import { PerspectiveCamera, Terrain, Vegetation, Mesh, voronoiFracture } from "nova";
import { describe, expect, it } from "nova/test";

describe("fx", () => {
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
        const plants = new Vegetation({ terrain, seed: 5 });
        for (let i = 0; i < 12; i++) plants.update(camera, i / 60);
        expect(plants.instanceCount).toBeGreaterThan(100);
        const again = new Vegetation({ terrain, seed: 5 });
        for (let i = 0; i < 12; i++) again.update(camera, i / 60);
        expect(again.instanceCount).toBe(plants.instanceCount);
    });

    it("vegetation stays out of the ray tracing structures unless asked", () => {
        const terrain = new Terrain({ size: 1024, seed: 1 });
        const traced = (v: Vegetation): boolean[] => { const out: boolean[] = []; v.traverse((o) => { if (o instanceof Mesh) out.push(o.traced); }); return out; };
        expect(traced(new Vegetation({ terrain })).every((t) => !t)).toBe(true);
        expect(traced(new Vegetation({ terrain, traced: true })).every((t) => t)).toBe(true);
    });
});
