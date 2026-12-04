// Three.js-style script "object3d-api": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: object3d-api", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const group = new THREE.Group();
        group.name = "root";
        const a = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        a.name = "a";
        const b = a.clone();
        b.name = "b";
        b.position.set(1, 2, 3);
        group.add(a, b);
        scene.add(group);
        group.scale.setScalar(2);
        group.rotation.y = Math.PI / 2;
        scene.updateMatrixWorld(true);
        const names: string[] = [];
        scene.traverse((o) => names.push(o.name));
        if (names.join(",") !== ",root,a,b") throw new Error("traverse order: " + names.join(","));
        if (scene.getObjectByName("b") !== b) throw new Error("getObjectByName failed");
        const p = b.getWorldPosition(new THREE.Vector3());
        if (Math.abs(p.x - 6) > 1e-5 || Math.abs(p.y - 4) > 1e-5 || Math.abs(p.z + 2) > 1e-5) throw new Error("world position " + p.toArray());
        group.remove(a);
        if (a.parent !== null || group.children.length !== 1) throw new Error("remove failed");
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.z = 5;
        renderer = new THREE.WebGLRenderer();
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 1)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
