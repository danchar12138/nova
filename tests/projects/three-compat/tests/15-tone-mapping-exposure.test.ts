// Three.js-style script "tone-mapping-exposure": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: tone-mapping-exposure", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x303030);
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.z = 4;
        renderer = new THREE.WebGLRenderer();
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.4;
        renderer.outputColorSpace = "srgb";
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.2 }));
        scene.add(mesh);
        scene.add(new THREE.DirectionalLight(0xffffff, 8));
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 8)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
