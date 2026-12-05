// Decals paint the surface inside their box and nothing else; the paint follows the box.
import { Color, DataTexture, Decal, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { describe, expect, it, waitFrames } from "nova/test";

describe("decals", () => {
    it("a red decal on a grey floor colors the pixels under it only", async () => {
        const scene = new Scene();
        scene.background = new Color(0x000000);
        const floor = new Mesh(new PlaneGeometry(10, 10), new MeshStandardMaterial({ color: 0x808080, roughness: 1 }));
        floor.rotation.x = -Math.PI / 2;
        scene.add(floor);
        scene.add(Object.assign(new DirectionalLight(0xffffff, 3), { position: { x: 0, y: 5, z: 1 } } as never));
        const texel = new DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
        texel.colorSpace = "srgb";
        const decal = new Decal({ map: texel, width: 2, height: 2, depth: 1 });
        decal.position.set(0, 0.1, 0);
        decal.rotation.x = -Math.PI / 2;
        scene.add(decal);
        const camera = new PerspectiveCamera(50, 1, 0.1, 50);
        camera.position.set(0, 6, 0.01);
        camera.lookAt(0, 0, 0);
        const renderer = new Renderer({ width: 128, height: 128, present: false });
        renderer.antialiasing = "none";
        renderer.render(scene, camera);
        await waitFrames(3);
        renderer.render(scene, camera);
        const shot = await renderer.outputTexture.read();
        const bytes = new Uint8Array(shot.data);
        const at = (x: number, y: number): number[] => [0, 1, 2].map((c) => bytes[y * shot.rowPitch + x * 4 + c]!);
        const middle = at(64, 64), corner = at(8, 8);
        renderer.dispose();
        // The camera looks straight down from 6 m with a 50 degree field: the 2 m decal covers the middle ~35 percent of the image.
        expect(middle[0]! > 120 && middle[1]! < 60 && middle[2]! < 60).toBe(true);
        expect(Math.abs(corner[0]! - corner[1]!) < 12 && corner[0]! > 20).toBe(true);
    });
});
