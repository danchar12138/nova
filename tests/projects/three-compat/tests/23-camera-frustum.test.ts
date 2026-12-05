// Three.js-style script "camera-frustum": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: camera-frustum", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 50);
        camera.position.set(0, 0, 10);
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld(true);
        renderer = new THREE.WebGLRenderer();
        const frustum = new THREE.Frustum();
        frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
        const inside = new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial({ color: 0xffffff }));
        const outside = new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial({ color: 0xff0000 }));
        outside.position.set(100, 0, 0);
        scene.add(inside, outside);
        scene.updateMatrixWorld(true);
        if (!frustum.intersectsSphere(inside.getWorldSphere())) throw new Error("the sphere in front of the camera should be inside the frustum");
        if (frustum.intersectsSphere(outside.getWorldSphere())) throw new Error("the far-off sphere should be outside the frustum");
        const dir = camera.getWorldDirection(new THREE.Vector3());
        if (Math.abs(dir.z + 1) > 1e-5) throw new Error("camera should look down -Z, got " + dir.toArray());
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 2)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
