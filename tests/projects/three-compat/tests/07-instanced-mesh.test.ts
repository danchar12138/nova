// Three.js-style script "instanced-mesh": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: instanced-mesh", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
        camera.position.set(0, 12, 18);
        camera.lookAt(0, 0, 0);
        renderer = new THREE.WebGLRenderer();
        const count = 400;
        const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshStandardMaterial({ color: 0x44aaff }), count);
        const dummy = new THREE.Object3D();
        let i = 0;
        for (let x = 0; x < 20; x++) {
            for (let z = 0; z < 20; z++) {
                dummy.position.set(x - 10, Math.sin(x * 0.5) + Math.cos(z * 0.5), z - 10);
                dummy.updateMatrix();
                mesh.setMatrixAt(i++, dummy.matrix);
            }
        }
        mesh.instanceMatrixNeedsUpdate = true;
        scene.add(mesh);
        scene.add(new THREE.DirectionalLight(0xffffff, 3));
        scene.add(new THREE.AmbientLight(0xffffff, 0.3));
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 3)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
