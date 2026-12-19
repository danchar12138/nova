import { createSpecies, legacyStyle } from "../../../tests/fixtures/vegetation";
import { ClothMaterial, Color, createPhotometricPreset, PerspectiveCamera, SkinMaterial, TerrainHeight, Vegetation } from "nova";
import { describe, expect, it } from "nova/test";

describe("visual defaults", () => {
    it("maps skin color and preserves cloth tint unless fuzz is explicitly colored", () => {
        const tint = new Color(0x663322);
        const skin = new SkinMaterial({ color: 0x663322 });
        expect(skin.baseColor.r).toBe(tint.r);
        expect(skin.baseColor.b).toBe(tint.b);
        expect(new SkinMaterial({ baseColor: 0x663322, color: 0xffffff }).baseColor.r).toBe(tint.r);
        const cloth = new ClothMaterial({ baseColor: tint });
        expect(cloth.fuzzColor.r).toBe(tint.r);
        expect(cloth.fuzzColor.b).toBe(tint.b);
        expect(new ClothMaterial({ baseColor: tint, fuzzColor: 0xffffff }).fuzzColor.b).toBe(1);
    });

    it("plants on dry zero-height ground but respects water and explicit altitude", () => {
        const ground = { height: { size: 64 }, heightAt: () => 0, normalAt: (): [number, number, number] => [0, 1, 0] };
        const tree = createSpecies("conifer", { spacing: 4, probability: 1, clusterThreshold: 0, lodDistance: 12, maxDistance: 18 });
        const camera = new PerspectiveCamera();
        const plant = (terrain: typeof ground & { seaLevel?: number }, minHeight?: number): number => {
            const forest = new Vegetation({ ...legacyStyle(), terrain, species: [{ ...tree, minHeight }], traced: false, seed: 29 });
            for (let frame = 0; frame < 10; frame++) forest.update(camera, 0);
            return forest.instanceCount;
        };
        const dry = plant(ground);
        expect(dry > 0).toBe(true);
        expect(plant(ground)).toBe(dry);
        expect(plant({ ...ground, seaLevel: 0 })).toBe(0);
        expect(plant(ground, 4)).toBe(0);
    });

    it("gives basin, valley and coast distinct macro profiles", () => {
        const basin = new TerrainHeight({ preset: "basin", size: 512 });
        const valley = new TerrainHeight({ preset: "valley", size: 512 });
        const coast = new TerrainHeight({ preset: "coast", size: 512 });
        expect(basin.heightAt(0, 225) - basin.heightAt(0, 0) > 35).toBe(true);
        expect(valley.heightAt(225, 0) - valley.heightAt(0, 225) > 35).toBe(true);
        expect(coast.heightAt(-225, 0) < 0 && coast.heightAt(225, 0) > 30).toBe(true);
    });

    it("meters the five lighting presets with consistent exposure units", () => {
        const values = (["sunny-noon", "overcast", "window", "dusk", "street-night"] as const).map(createPhotometricPreset);
        expect(values.map((v) => v.key.type)).toEqual(["DirectionalLight", "AmbientLight", "RectAreaLight", "DirectionalLight", "PointLight"]);
        for (const v of values) expect(Math.abs(v.exposure * v.meteredLux - Math.PI) < 1e-10).toBe(true);
        const street = values[4]!;
        expect(street.meteredLux).toBe(street.key.intensity / street.key.position.y ** 2 + street.fill!.intensity);
    });
});
