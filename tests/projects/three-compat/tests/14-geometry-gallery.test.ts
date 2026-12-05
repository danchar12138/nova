// Three.js-style script "geometry-gallery": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: geometry-gallery", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.set(0, 0, 12);
        renderer = new THREE.WebGLRenderer();
        const geometries = [
            new THREE.BoxGeometry(1, 1, 1), new THREE.SphereGeometry(0.7, 24, 16), new THREE.CylinderGeometry(0.5, 0.5, 1.2, 24), new THREE.ConeGeometry(0.6, 1.2, 24),
            new THREE.TorusGeometry(0.6, 0.2, 16, 32), new THREE.CapsuleGeometry(0.4, 0.8, 8, 16), new THREE.CircleGeometry(0.7, 32), new THREE.RingGeometry(0.3, 0.7, 32),
        ];
        geometries.forEach((g, i) => {
            const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(i / 8, 0.7, 0.55), side: THREE.DoubleSide }));
            m.position.set((i % 4) * 2.5 - 3.75, i < 4 ? 1.5 : -1.5, 0);
            scene.add(m);
        });
        scene.add(new THREE.DirectionalLight(0xffffff, 3), new THREE.AmbientLight(0xffffff, 0.4));
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 10)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
