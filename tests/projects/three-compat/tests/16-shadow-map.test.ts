// Three.js-style script "shadow-map": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: shadow-map", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.set(4, 5, 8);
        camera.lookAt(0, 0.5, 0);
        renderer = new THREE.WebGLRenderer();
        renderer.shadowMap.enabled = true;
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), new THREE.MeshStandardMaterial({ color: 0xdddddd }));
        floor.rotation.x = -Math.PI / 2;
        floor.receiveShadow = true;
        scene.add(floor);
        const cube = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0xcc5533 }));
        cube.position.y = 0.75;
        cube.castShadow = true;
        scene.add(cube);
        const light = new THREE.DirectionalLight(0xffffff, 3);
        light.position.set(-4, 6, 3);
        light.castShadow = true;
        light.shadow.mapSize.set(1024, 1024);
        scene.add(light);
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 8)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
