// Three.js-style script "point-lights": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: point-lights", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x101018);
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.set(0, 3, 8);
        camera.lookAt(0, 0, 0);
        renderer = new THREE.WebGLRenderer();
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x888888 }));
        floor.rotation.x = -Math.PI / 2;
        scene.add(floor);
        for (let i = 0; i < 3; i++) {
            const light = new THREE.PointLight([0xff4444, 0x44ff44, 0x4444ff][i], 60, 20);
            light.position.set(-4 + i * 4, 1.5, 0);
            scene.add(light);
        }
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 8)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
