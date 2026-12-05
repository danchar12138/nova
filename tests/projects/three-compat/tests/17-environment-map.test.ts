// Three.js-style script "environment-map": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: environment-map", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const size = 64;
        const data = new Float32Array(size * (size / 2) * 4);
        for (let y = 0; y < size / 2; y++) for (let x = 0; x < size; x++) {
            const o = (y * size + x) * 4;
            const t = y / (size / 2);
            data[o] = 0.3 + 1.2 * (1 - t); data[o + 1] = 0.5 + 0.8 * (1 - t); data[o + 2] = 1.0 * (1 - t) + 0.2; data[o + 3] = 1;
        }
        const env = new THREE.DataTexture(data, size, size / 2, "rgba32f");
        env.mapping = "equirectangular";
        env.needsUpdate = true;
        const scene = new THREE.Scene();
        scene.environment = env;
        scene.background = new THREE.Color(0x000000);
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.z = 4;
        renderer = new THREE.WebGLRenderer();
        scene.add(new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.15 })));
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 10)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
