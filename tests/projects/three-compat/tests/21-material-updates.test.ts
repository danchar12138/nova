// Three.js-style script "material-updates": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: material-updates", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.z = 4;
        renderer = new THREE.WebGLRenderer();
        const material = new THREE.MeshStandardMaterial({ color: 0x00ff00, roughness: 0.5 });
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), material);
        scene.add(mesh);
        scene.add(new THREE.DirectionalLight(0xffffff, 3), new THREE.AmbientLight(0xffffff, 0.4));
        renderer.render(scene, camera);
        material.color.set(0xff0000);
        material.roughness = 0.1;
        material.metalness = 0.8;
        material.needsUpdate = true;
        mesh.scale.set(1.2, 1.2, 1.2);
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 8)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
