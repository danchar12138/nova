// The logic of the 3D starter, without rendering: the cube's angle and the camera's orbit position.

/** A rotation that advances by `speed` radians per second. */
export class Spinner {
    /** Current angle in radians, kept in [0, 2*PI). */
    angle = 0;

    /** Advances the angle by `dt` seconds at `speed` radians per second. */
    step(dt: number, speed: number): void {
        this.angle = (this.angle + dt * speed) % (Math.PI * 2);
    }
}

/** Camera position on a circle of `radius` metres around the origin at height `height` metres, `angle` in radians. */
export function orbitPosition(angle: number, radius: number, height: number): [number, number, number] {
    return [Math.sin(angle) * radius, height, Math.cos(angle) * radius];
}
