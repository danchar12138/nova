import { Animator, BakedGeometry, DeformedGeometry, MeshBasicMaterial, PerspectiveCamera, Renderer, Scene, Skeleton, Skin, SkinnedMesh, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("project deformation > GPU skin follows a two-link IK target, offsets and normals", async () => {
    const joint = (x: number) => [x, 0, 0, 0, 0, 0, 1, 1, 1, 1];
    const rig = new Skeleton(["a", "b", "c"], [-1, 0, 1], [...joint(0), ...joint(1), ...joint(1)]);
    const animator = new Animator(rig);
    const skin = new Skin(rig, [2], new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, -2,0,0,1]));
    const offsets = [new Vector3(), new Vector3(0.1, 0, 0), new Vector3(0, 0.1, 0)];
    const vertices = new Float32Array(48), words = new Uint32Array(vertices.buffer);
    offsets.forEach((p, i) => {
        vertices.set([2 + p.x, p.y, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1], 16 * i);
        words[16 * i + 15] = 255;
    });
    const geo = new DeformedGeometry(new BakedGeometry(vertices, new Uint32Array([0, 1, 2]), [2, 0, 0], [2.1, 0.1, 0]), null, 3);
    const scene = new Scene(), camera = new PerspectiveCamera(60, 1), r = new Renderer({width:32, height:32, present:false, upscaler:"off"});
    try {
        r.mode = "raster"; r.antialiasing = "none";
        scene.add(new SkinnedMesh(geo, new MeshBasicMaterial(), animator, skin));
        camera.position.set(0, 0, 4);
        for (const z of [0, 0.35, -0.4]) {
            animator.setIk("constraint", {root: 0, mid: 1, end: 2, target: [1, 1, z], pole: [0, 1, 0]}).update(0);
            r.render(scene, camera);
            const data = new Float32Array(await geo.deformed!.read()), bone = animator.boneMatrix(2);
            expect(new Vector3().fromArray(data).distanceTo(new Vector3(1, 1, z))).toBeLessThan(0.001);
            for (const [i, offset] of offsets.entries()) {
                expect(new Vector3().fromArray(data, i * 16).distanceTo(offset.clone().applyMatrix4(bone))).toBeLessThan(0.001);
                const normal = new Vector3().fromArray(data, i * 16 + 3);
                expect(normal.dot(new Vector3().fromArray(bone.elements, 8))).toBeGreaterThan(0.999);
            }
        }
    } finally { r.dispose(); geo.dispose(); animator.dispose(); rig.dispose(); }
});
