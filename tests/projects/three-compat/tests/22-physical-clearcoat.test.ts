// Three.js-style script "physical-clearcoat": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: physical-clearcoat", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 100);
        camera.position.z = 5;
        renderer = new THREE.WebGLRenderer();
        const paint = new THREE.MeshPhysicalMaterial({ color: 0x990000, metalness: 0.6, roughness: 0.4, clearcoat: 1, clearcoatRoughness: 0.05 });
        scene.add(new THREE.Mesh(new THREE.TorusGeometry(1, 0.45, 64, 32), paint));
        scene.add(new THREE.DirectionalLight(0xffffff, 4), new THREE.AmbientLight(0xffffff, 0.3));
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 8)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
