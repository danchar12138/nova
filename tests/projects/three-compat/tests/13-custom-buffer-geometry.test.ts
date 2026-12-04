// Three.js-style script "custom-buffer-geometry": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: custom-buffer-geometry", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.z = 4;
        renderer = new THREE.WebGLRenderer();
        const geometry = new THREE.BufferGeometry();
        const vertices = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0, 1, -1, 0, 2, 1, 0, 0, 1, 0]);
        geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
        geometry.computeVertexNormals();
        const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0xffaa00, side: THREE.DoubleSide }));
        mesh.position.x = -0.5;
        scene.add(mesh);
        scene.add(new THREE.DirectionalLight(0xffffff, 3), new THREE.AmbientLight(0xffffff, 0.4));
        renderer.render(scene, camera);
        const n = geometry.getAttribute("normal");
        if (!n || Math.abs(n.array[2]) < 0.99) throw new Error("computeVertexNormals should give +Z normals");
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 2)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
