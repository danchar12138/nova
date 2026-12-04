// Three.js-style script "orbit-controls": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: orbit-controls", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 100);
        camera.position.set(3, 2, 5);
        renderer = new THREE.WebGLRenderer();
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.target.set(0, 0.5, 0);
        controls.minDistance = 2;
        controls.maxDistance = 20;
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x88cc88 })));
        scene.add(new THREE.DirectionalLight(0xffffff, 3), new THREE.AmbientLight(0xffffff, 0.3));
        function animate() {
            requestAnimationFrame(animate);
            controls.update();
            renderer.render(scene, camera);
        }
        animate();
        const distance = camera.position.distanceTo(controls.target);
        controls.dolly(0.5);
        controls.enableDamping = false;
        controls.update();
        if (camera.position.distanceTo(controls.target) >= distance) throw new Error("dolly(0.5) should move the camera closer");
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 6)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
