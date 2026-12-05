// Three.js-style script "group-hierarchy": the code between the markers is what a Three.js tutorial contains and runs through the
// "three" import alias without changes; only the harness around it is nova specific.
import * as THREE from "three";
import { describe, it } from "nova/test";
import { snapshot } from "./support";

describe("three: group-hierarchy", () => {
    it("runs and draws something", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let renderer: any;
        // ---- script begin ----
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 100);
        camera.position.set(0, 2, 9);
        camera.lookAt(0, 0, 0);
        renderer = new THREE.WebGLRenderer();
        const solar = new THREE.Group();
        scene.add(solar);
        const sun = new THREE.Mesh(new THREE.SphereGeometry(1.2, 32, 16), new THREE.MeshBasicMaterial({ color: 0xffcc33 }));
        solar.add(sun);
        const orbit = new THREE.Group();
        solar.add(orbit);
        const planet = new THREE.Mesh(new THREE.SphereGeometry(0.4, 24, 12), new THREE.MeshStandardMaterial({ color: 0x3366ff }));
        planet.position.x = 4;
        orbit.add(planet);
        const moon = new THREE.Mesh(new THREE.SphereGeometry(0.15, 16, 8), new THREE.MeshStandardMaterial({ color: 0xcccccc }));
        moon.position.x = 0.9;
        planet.add(moon);
        scene.add(new THREE.PointLight(0xffffff, 200));
        orbit.rotation.y = 0.8;
        renderer.render(scene, camera);
        const world = new THREE.Vector3();
        moon.getWorldPosition(world);
        const expected = 4.9;
        if (Math.abs(world.length() - expected) > 1e-4) throw new Error("world position of the moon is wrong: " + world.toArray());
        // ---- script end ----
        const { colors, mean } = await snapshot(renderer);
        void mean;
        if (!(colors >= 6)) throw new Error(`image too plain: colors=${colors} mean=${mean.toFixed(1)}`);
        renderer.dispose();
    });
});
