// Three.js-style script "hemisphere-light": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: hemisphere-light", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
        camera.position.set(0, 1, 6);
        renderer = new THREE.WebGLRenderer();
        scene.add(new THREE.HemisphereLight(0xaaccff, 0x442200, 2));
        const knot = new THREE.Mesh(new THREE.TorusGeometry(1, 0.35, 64, 16), new THREE.MeshLambertMaterial({ color: 0xffffff }));
        scene.add(knot);
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 6)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
