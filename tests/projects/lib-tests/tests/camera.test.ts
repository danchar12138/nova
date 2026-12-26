import { Group, OrthographicCamera, PerspectiveCamera, Raycaster, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

describe("camera world queries", () => {
    for (const camera of [new PerspectiveCamera(60, 1.6), new OrthographicCamera(-2, 2, 1, -1)]) {
        it(`${camera.type} tracks yaw, pitch and off-center projection before render`, () => {
            const yaw = new Group(), pitch = new Group(), cast = new Raycaster();
            yaw.add(pitch);
            pitch.add(camera);
            yaw.updateMatrixWorld();
            yaw.rotation.y = Math.PI / 2;
            pitch.rotation.x = Math.PI / 6;
            cast.setFromCamera({ x: 0, y: 0 }, camera);
            const expected = new Vector3(-Math.sqrt(3) / 2, 0.5, 0);
            expect(cast.ray.direction.dot(expected)).toBeCloseTo(1, 5);
            expect(cast.ray.direction.dot(camera.getWorldDirection())).toBeCloseTo(1, 5);
            yaw.position.set(7, -3, 5);
            const point = { x: 0.4, y: -0.75 };
            cast.setFromCamera(point, camera);
            const world = cast.ray.origin.clone().addScaledVector(cast.ray.direction, 4);
            yaw.updateMatrixWorld();
            const projected = world.applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix);
            expect(projected.x).toBeCloseTo(point.x, 5);
            expect(projected.y).toBeCloseTo(point.y, 5);
        });
    }
});
