import { Vector3 } from "./vector";

/**
 * Spherical coordinates: `radius`, polar angle `phi` from +Y (0..pi) and azimuth `theta` around Y from +Z (Three.js convention).
 *
 * @example
 * const orbit = new Spherical().setFromVector3(camera.position.clone().sub(target));
 * orbit.theta += 0.02;   // radians around Y
 * camera.position.setFromSpherical(orbit.makeSafe()).add(target);
 */
export class Spherical {
    constructor(public radius = 1, public phi = 0, public theta = 0) {}
    set(radius: number, phi: number, theta: number): this { this.radius = radius; this.phi = phi; this.theta = theta; return this; }
    copy(o: Spherical): this { return this.set(o.radius, o.phi, o.theta); }
    clone(): Spherical { return new Spherical(this.radius, this.phi, this.theta); }
    /** Keeps phi away from the poles so lookAt stays well defined. */
    makeSafe(): this { const e = 1e-6; this.phi = Math.max(e, Math.min(Math.PI - e, this.phi)); return this; }
    setFromVector3(v: Vector3): this { return this.setFromCartesianCoords(v.x, v.y, v.z); }
    setFromCartesianCoords(x: number, y: number, z: number): this {
        this.radius = Math.sqrt(x * x + y * y + z * z);
        if (this.radius === 0) { this.theta = 0; this.phi = 0; }
        else { this.theta = Math.atan2(x, z); this.phi = Math.acos(Math.max(-1, Math.min(1, y / this.radius))); }
        return this;
    }
}
