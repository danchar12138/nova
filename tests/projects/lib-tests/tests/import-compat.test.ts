import * as THREE from "three";
import { Clock, HemisphereLight, MathUtils, MeshLambertMaterial, MeshPhongMaterial, OrbitControls, PerspectiveCamera, Renderer, Vector2, Vector3 } from "nova";
import { expect, it } from "nova/test";

it("import compatibility > resolves aliases and preserves numerical contracts", () => {
    expect(THREE.WebGLRenderer === Renderer).toBe(true);
    expect(THREE.Vector3 === Vector3).toBe(true);
    expect(new Vector2(3, 4).length()).toBe(5);
    expect(MathUtils.clamp(7, 0, 2)).toBe(2);
    const clock = new Clock(false);
    expect(clock.getDelta()).toBe(0);
    expect(clock.running).toBe(false);
    const light = new HemisphereLight(0, 0, 0);
    expect(light.intensity).toBe(0);
    const a = new MeshLambertMaterial(), b = new MeshPhongMaterial();
    expect(a.type).toBe("MeshLambertMaterial");
    expect(b.type).toBe("MeshPhongMaterial");
    a.dispose(); b.dispose();
    const camera = new PerspectiveCamera();
    camera.position.set(0, 0, 2);
    const controls = new OrbitControls(camera);
    controls.enabled = false;
    controls.rotate(Math.PI / 2, 0);
    controls.update();
    expect(camera.position.x).toBeCloseTo(-2, 6);
    expect(camera.position.z).toBeCloseTo(0, 6);
    controls.dispose();
});
