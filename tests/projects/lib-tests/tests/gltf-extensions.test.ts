// glTF material layer extensions: transmission + volume, sheen, specular, anisotropy and iridescence survive the cook and land on
// MeshPhysicalMaterial (which the renderer maps onto OpenPBR); dispersion has no counterpart and is reported by the cook.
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
        // dispersion is not supported: the cook says so instead of dropping it silently
        const finding = model.validation.find((f) => f.code === "unsupported-extension");
        expect(finding?.message.includes("KHR_materials_dispersion")).toBe(true);
    });
});
