import { createHumanoid, fs, FullBodyIK, Group, PerspectiveCamera, Quaternion, Renderer, Scene, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("posed character > eyes are visible in front of the correctly culled face", async () => {
    const hero = createHumanoid({ clips: false }), scene = new Scene(), camera = new PerspectiveCamera(30, 1, 0.01, 10);
    const r = new Renderer({width:64, height:64, present:false, upscaler:"off"});
    try {
        r.mode = "raster"; r.antialiasing = "none";
        scene.add(hero.root); hero.animator.update(0); hero.update();
        expect(hero.eyes.length).toBe(2);
        for (const eye of hero.eyes) {
            camera.position.copy(eye.position); camera.position.z += 0.5;
            r.render(scene, camera);
            expect((await r.inspectPixel(32, 32)).objectId).toBe(eye.id);
        }
    } finally { r.dispose(); hero.dispose(); }
});

it("posed character > GPU palm and sole vertices follow offset and rotated targets, not just IK goals", async () => {
    const hero = createHumanoid({ clips: false, eyes: false }), scene = new Scene(), camera = new PerspectiveCamera(50, 1);
    const ik = new FullBodyIK(hero), r = new Renderer({width:64, height:64, present:false, upscaler:"off"});
    try {
        r.mode = "raster"; r.antialiasing = "none";
        scene.add(hero.root); hero.animator.update(0);
        camera.position.set(0, 1, 3);
        const probes = [
            { name: "hand.L", part: "skin", socket: new Vector3(0.055, -0.022, 0.005), center: new Vector3(0.2,1.3,0.32) },
            { name: "foot.R", part: "shoes", socket: new Vector3(0,-0.035,0.04), center: new Vector3(-0.12,0.22,0.08) },
        ] as const;
        const samples: number[] = [];
        for (const { name, part, socket, center } of probes) {
            const target = new Group(); target.position.copy(center); scene.add(target);
            const geo = hero.meshes.find(m => m.name === `humanoid ${part}`)!.deformedGeometry;
            // Find the actual surface point in the bind mesh, independently of the runtime IK solution.
            hero.animator.update(0);
            const rest = socket.clone().applyMatrix4(hero.animator.boneMatrix(name));
            const v = geo.source.bakedVertices;
            let index = -1;
            for (let j = 0; j < v.length; j += 16) if (new Vector3().fromArray(v, j).distanceTo(rest) < 1e-5) { index = j; break; }
            expect(index).toBeGreaterThanOrEqual(0);
            const point = new Vector3(0, 0.04, 0);
            ik.contact(name, target, { point, socket, rotation: new Quaternion() });
            for (const angle of [0, 0.35, -0.4]) {
                target.rotation.x = angle;
                hero.animator.update(0); ik.solve();
                r.render(scene, camera);
                const data = new Float32Array(await geo.deformed!.read());
                const vertex = new Vector3().fromArray(data, index);
                const error = vertex.distanceTo(target.localToWorld(point.clone()));
                samples.push(error);
                const normal = new Vector3().fromArray(data, index + 3);
                expect(normal.dot(new Vector3(0,-1,0).applyQuaternion(target.quaternion))).toBeGreaterThan(0.999);
            }
            ik.clear();
        }
        fs.writeFile(".nova/skin-contact.json", JSON.stringify(samples));
        expect(Math.max(...samples)).toBeLessThan(0.001);
    } finally { r.dispose(); hero.dispose(); }
});
