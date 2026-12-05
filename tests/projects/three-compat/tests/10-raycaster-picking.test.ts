// Three.js-style script "raycaster-picking": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: raycaster-picking", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 100);
        camera.position.set(0, 0, 6);
        renderer = new THREE.WebGLRenderer();
        const near = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12), new THREE.MeshBasicMaterial({ color: 0xff0000 }));
        near.position.z = 1;
        const far = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ color: 0x0000ff }));
        far.position.z = -2;
        scene.add(near, far);
        scene.updateMatrixWorld(true);
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
        const hits = raycaster.intersectObjects(scene.children);
        if (hits.length < 2) throw new Error("expected two hits, got " + hits.length);
        if (hits[0].object !== near) throw new Error("the sphere should be hit first");
        if (Math.abs(hits[0].distance - 4) > 0.05) throw new Error("distance to the sphere should be 4, got " + hits[0].distance);
        if (Math.abs(hits[1].distance - 7) > 0.05) throw new Error("distance to the box should be 7, got " + hits[1].distance);
        raycaster.setFromCamera(new THREE.Vector2(0.95, 0.95), camera);
        if (raycaster.intersectObjects(scene.children).length !== 0) throw new Error("a ray at the corner should miss");
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 2)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
