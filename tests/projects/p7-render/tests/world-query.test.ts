import { Group, Mesh, PerspectiveCamera, PlaneGeometry, Renderer, Scene, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("world query > sampling an attachment before render does not leave its mesh behind", async () => {
    const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    const scene = new Scene(), parent = new Group(), camera = new PerspectiveCamera(90, 1, 0.01, 10);
    const mesh = new Mesh(new PlaneGeometry(0.5, 0.5));
    try {
        camera.position.z = 1;
        renderer.mode = "raster"; renderer.antialiasing = "none";
        scene.add(parent); parent.add(mesh); parent.position.x = -0.5;
        renderer.render(scene, camera);
        expect((await renderer.inspectPixel(8, 16)).objectId).toBe(mesh.id);
        const version = mesh.worldVersion;
        parent.position.x = 0.5;
        expect(mesh.localToWorld(new Vector3()).x).toBe(0.5);
        expect(mesh.worldToLocal(new Vector3(0.5, 0, 0)).x).toBe(0);
        renderer.render(scene, camera);
        expect((await renderer.inspectPixel(24, 16)).objectId).toBe(mesh.id);
        expect((await renderer.inspectPixel(8, 16)).kind).toBe("empty");
        expect(mesh.worldVersion).toBe(version + 1);
    } finally { renderer.dispose(); }
});
