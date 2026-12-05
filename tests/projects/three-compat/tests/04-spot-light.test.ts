// Three.js-style script "spot-light": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: spot-light", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.set(0, 4, 8);
        camera.lookAt(0, 0, 0);
        renderer = new THREE.WebGLRenderer();
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), new THREE.MeshStandardMaterial({ color: 0xaaaaaa }));
        floor.rotation.x = -Math.PI / 2;
        scene.add(floor);
        const spot = new THREE.SpotLight(0xffffff, 400);
        spot.position.set(0, 6, 2);
        spot.angle = Math.PI / 6;
        spot.penumbra = 0.4;
        spot.target.position.set(0, 0, 0);
        scene.add(spot);
        scene.add(spot.target);
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 6)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
