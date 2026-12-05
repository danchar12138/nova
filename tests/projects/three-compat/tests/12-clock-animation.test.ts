// Three.js-style script "clock-animation": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: clock-animation", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 100);
        camera.position.z = 5;
        renderer = new THREE.WebGLRenderer();
        const clock = new THREE.Clock();
        const mesh = new THREE.Mesh(new THREE.TorusGeometry(1, 0.3, 32, 16), new THREE.MeshPhongMaterial({ color: 0xff8800, shininess: 80 }));
        scene.add(mesh);
        scene.add(new THREE.DirectionalLight(0xffffff, 3), new THREE.AmbientLight(0xffffff, 0.4));
        renderer.setAnimationLoop(() => {
            const delta = clock.getDelta();
            mesh.rotation.x += delta;
            mesh.rotation.y += delta * 0.5;
            renderer.render(scene, camera);
        });
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 6)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
