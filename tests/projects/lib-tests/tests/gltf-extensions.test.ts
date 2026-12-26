// glTF material layer extensions: transmission + volume, sheen, specular, anisotropy and iridescence survive the cook and land on
// MeshPhysicalMaterial (which the renderer maps onto OpenPBR). Each extension texture keeps its own sampler and transform.
import { GLTFLoader, Mesh, MeshPhysicalMaterial } from "nova";
import { describe, expect, it } from "nova/test";

const near = (a: number, b: number, eps = 1e-5) => expect(Math.abs(a - b)).toBeLessThan(eps);

describe("GLTFLoader material extensions", () => {
    it("maps transmission, volume, sheen, specular, anisotropy and iridescence onto MeshPhysicalMaterial", async () => {
        const model = await new GLTFLoader().loadAsync("assets/transmission.gltf");
        let mesh: Mesh | null = null;
        model.scene.traverse((o) => { if (o instanceof Mesh) mesh = o; });
        const m = (mesh as Mesh | null)?.material as MeshPhysicalMaterial;
        expect(m instanceof MeshPhysicalMaterial).toBe(true);
        near(m.transmission, 0.85);
        near(m.thickness, 0.2);
        near(m.attenuationDistance, 1.5);
        near(m.attenuationColor.g, 0.8);   // Color is linear: the file's value is kept as is
        near(m.sheen, 1);
        near(m.sheenColor.r, 0.9); near(m.sheenRoughness, 0.4);
        near(m.specularIntensity, 0.6); near(m.specularColor.b, 0.8);
        near(m.anisotropy, 0.5); near(m.anisotropyRotation, 0.7);
        near(m.iridescence, 0.8); near(m.iridescenceIOR, 1.4);
        expect(m.iridescenceThicknessRange[0]).toBe(150);
        expect(m.iridescenceThicknessRange[1]).toBe(350);
        near(m.dispersion, 0.3);   // KHR_materials_dispersion is imported
        expect(model.validation.some((f) => f.code === "unsupported-extension")).toBe(false);
    });

    it("preserves the extension textures and keeps a texture transform rotation of any angle", async () => {
        const model = await new GLTFLoader().loadAsync("assets/ext-textures.gltf");
        let mesh: Mesh | null = null;
        model.scene.traverse((o) => { if (o instanceof Mesh) mesh = o; });
        const m = (mesh as Mesh | null)?.material as MeshPhysicalMaterial;
        near(m.dispersion, 0.3);
        // clearcoat weight (image 0, r) and roughness (image 1, g) come from independent images
        const normal = m.clearcoatNormalMap!;
        near(m.clearcoatNormalScale, 0.375); near(normal.rotation, 0.25); near(normal.offset[1], 0.75);
        expect((normal.data as Uint8Array)[0]).toBe(51);
        const coat = m.clearcoatMap!;
        expect((coat.data as Uint8Array)[0]).toBe(51);
        expect((m.clearcoatRoughnessMap!.data as Uint8Array)[1]).toBe(102);
        near(coat.rotation, 0.5); near(coat.repeat[0], 2); near(coat.offset[1], 0.5);
        expect(Array.from((m.sheenColorMap!.data as Uint8Array).slice(0, 3))).toEqual([255, 128, 0]);
        expect((m.sheenRoughnessMap!.data as Uint8Array)[3]).toBe(204);
        expect((m.transmissionMap!.data as Uint8Array)[0]).toBe(200);
        expect((m.thicknessMap!.data as Uint8Array)[1]).toBe(102);
        expect((m.specularIntensityMap!.data as Uint8Array)[3]).toBe(100);
        expect(m.specularColorMap).not.toBeNull();
        expect(m.specularColorMap!.colorSpace).toBe("srgb");
        expect(m.iridescenceMap).toBe(null);
        expect(m.iridescenceThicknessMap).not.toBeNull();
        expect(m.iridescenceThicknessMap!.colorSpace).toBe("linear");
        near(m.anisotropy, 0.75); near(m.anisotropyRotation, 0.25);
        expect(m.anisotropyMap).not.toBeNull();
        expect(Array.from((m.anisotropyMap!.data as Uint8Array).slice(0, 3))).toEqual([255, 128, 0]);
        expect(model.validation.some(f => f.code === "unsupported-extension")).toBe(false);
        near(m.anisotropyMap!.rotation, 0.375);
        expect(m.anisotropyMap!.repeat).toEqual([2, 2]);
        expect(m.anisotropyMap!.offset).toEqual([0.125, 0.25]);
        expect(m.anisotropyMap!.colorSpace).toBe("linear");
        expect(m.sheenColorMap!.colorSpace).toBe("srgb");
        expect(m.sheenRoughnessMap!.colorSpace).toBe("linear");
        expect(m.transmissionMap!.colorSpace).toBe("linear");
    });
});
