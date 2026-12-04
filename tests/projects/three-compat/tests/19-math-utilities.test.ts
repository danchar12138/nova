// Three.js-style script "math-utilities": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: math-utilities", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const v = new THREE.Vector3(1, 2, 3);
        const w = new THREE.Vector3(-2, 0.5, 4);
        const cross = new THREE.Vector3().crossVectors(v, w);
        if (Math.abs(cross.dot(v)) > 1e-9) throw new Error("cross product is not perpendicular");
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
        const r = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
        if (Math.abs(r.z + 1) > 1e-6) throw new Error("quaternion rotation " + r.toArray());
        const m = new THREE.Matrix4().compose(new THREE.Vector3(1, 2, 3), q, new THREE.Vector3(2, 2, 2));
        const inv = m.clone().invert();
        const id = new THREE.Matrix4().multiplyMatrices(m, inv);
        for (let i = 0; i < 16; i++) if (Math.abs(id.elements[i] - (i % 5 === 0 ? 1 : 0)) > 1e-5) throw new Error("matrix inverse");
        const c = new THREE.Color(0xff8800);
        if (c.getHex() !== 0xff8800) throw new Error("color round trip " + c.getHex().toString(16));
        if (THREE.MathUtils.clamp(5, 0, 1) !== 1 || Math.abs(THREE.MathUtils.degToRad(180) - Math.PI) > 1e-9) throw new Error("MathUtils");
        const box = new THREE.Box3().setFromPoints([new THREE.Vector3(-1, 0, 0), new THREE.Vector3(1, 2, 3)]);
        if (!box.containsPoint(new THREE.Vector3(0, 1, 1)) || box.getSize(new THREE.Vector3()).z !== 3) throw new Error("Box3");
        const euler = new THREE.Euler(0.3, 0.2, 0.1, "XYZ");
        const back = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().setFromEuler(euler), "XYZ");
        if (Math.abs(back.x - 0.3) > 1e-5) throw new Error("Euler round trip");
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        renderer = new THREE.WebGLRenderer();
        renderer.render(scene, camera);
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 1)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
