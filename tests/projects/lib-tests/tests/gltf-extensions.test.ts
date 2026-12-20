// glTF material layer extensions: transmission + volume, sheen, specular, anisotropy and iridescence survive the cook and land on
// MeshPhysicalMaterial (which the renderer maps onto OpenPBR). Extension textures are channel packed into the coat / layer / sheen maps.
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

    it("packs the extension textures and keeps a texture transform rotation of any angle", async () => {
        const model = await new GLTFLoader().loadAsync("assets/ext-textures.gltf");
        let mesh: Mesh | null = null;
        model.scene.traverse((o) => { if (o instanceof Mesh) mesh = o; });
        const m = (mesh as Mesh | null)?.material as MeshPhysicalMaterial;
        near(m.dispersion, 0.3);
        // clearcoat weight (image 0, r) and roughness (image 1, g) come from two images: one packed texture
        const normal = m.clearcoatNormalMap!;
        near(m.clearcoatNormalScale, 0.375); near(normal.rotation, 0.25); near(normal.offset[1], 0.75);
        expect((normal.data as Uint8Array)[0]).toBe(51);
        const coat = m.clearcoatMap!;
        expect(coat).toBe(m.clearcoatRoughnessMap);
        const px = coat.data as Uint8Array;
        expect([px[0], px[1], px[2], px[3]]).toEqual([51, 102, 255, 255]);
        near(coat.rotation, 0.5); near(coat.repeat[0], 2); near(coat.offset[1], 0.5);
        // sheen: rgb color + a roughness; layer: r transmission, a specular (b iridescence stays 255)
        const sheen = m.sheenMap!.data as Uint8Array;
        expect([sheen[0], sheen[1], sheen[2], sheen[3]]).toEqual([255, 128, 0, 204]);
        const layer = m.layerMap!.data as Uint8Array;
        expect([layer[0], layer[1], layer[2], layer[3]]).toEqual([200, 255, 255, 100]);
        near(m.anisotropy, 0.75); near(m.anisotropyRotation, 0.25);
        expect(m.anisotropyMap).not.toBeNull();
        expect(Array.from((m.anisotropyMap!.data as Uint8Array).slice(0, 3))).toEqual([255, 128, 0]);
        expect(model.validation.some(f => f.code === "unsupported-extension")).toBe(false);
        near(m.anisotropyMap!.rotation, 0.375);
        expect(m.anisotropyMap!.repeat).toEqual([2, 2]);
        expect(m.anisotropyMap!.offset).toEqual([0.125, 0.25]);
        expect(m.anisotropyMap!.colorSpace).toBe("linear");
        expect(m.sheenMap!.colorSpace).toBe("srgb");
        expect(m.layerMap!.colorSpace).toBe("linear");
    });
});
