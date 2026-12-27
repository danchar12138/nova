// OrbitControls: orbit, pan and dolly a camera around a target with the mouse.
//   left drag = rotate, right drag (or Shift + left drag) = pan, wheel = zoom. Call `controls.update()` once per frame.
import { display } from "./app";
import { Spherical, Vector3 } from "./math";
import type { Camera } from "./scene/camera";
import { input } from "./input";

/** Orbit, pan and dolly a camera around `target` with the mouse (angles in radians, distances in meters). Call `update()` once per frame.
 *
 * @effect 左键拖动可绕目标旋转视角，右键拖动可平移视角，滚轮可拉近或推远镜头。Dragging with the left button orbits the target, dragging with the right pans the view, and scrolling moves the camera closer or farther away.
 */
export class OrbitControls {
    enabled = true;
    target = new Vector3();
    minDistance = 0;
    maxDistance = Infinity;
    /** Polar angle limits in radians (0 = looking straight down from above). */
    minPolarAngle = 0;
    maxPolarAngle = Math.PI;
    enableDamping = false;
    dampingFactor = 0.05;
    enableRotate = true;
    enableZoom = true;
    enablePan = true;
    rotateSpeed = 1;
    zoomSpeed = 1;
    panSpeed = 1;
    autoRotate = false;
    /** Seconds per orbit at 60 fps = 60 / autoRotateSpeed (Three.js convention: 2 = 30 s per orbit). */
    autoRotateSpeed = 2;

    private readonly spherical = new Spherical();
    private readonly sphericalDelta = new Spherical();
    private readonly panOffset = new Vector3();
    private scale = 1;

    /** Reads Nova input on update when enabled. Disable input to supply rotate, pan and dolly yourself. */
    constructor(public object: Camera) {
        this.update();
    }

    update(): boolean {
        if (this.enabled) this.readInput();
        const position = this.object.position;
        const offset = new Vector3().copy(position).sub(this.target);
        this.spherical.setFromVector3(offset);
        if (this.autoRotate) this.sphericalDelta.theta -= ((2 * Math.PI) / 60 / 60) * this.autoRotateSpeed;
        const damp = this.enableDamping ? this.dampingFactor : 1;
        this.spherical.theta += this.sphericalDelta.theta * damp;
        this.spherical.phi += this.sphericalDelta.phi * damp;
        this.spherical.phi = Math.max(this.minPolarAngle, Math.min(this.maxPolarAngle, this.spherical.phi));
        this.spherical.makeSafe();
        this.spherical.radius = Math.max(this.minDistance, Math.min(this.maxDistance, this.spherical.radius * this.scale));
        this.target.addScaledVector(this.panOffset, damp);
        offset.setFromSpherical(this.spherical);
        position.copy(this.target).add(offset);
        this.object.lookAt(this.target);
        if (this.enableDamping) {
            this.sphericalDelta.theta *= 1 - this.dampingFactor;
            this.sphericalDelta.phi *= 1 - this.dampingFactor;
            this.panOffset.multiplyScalar(1 - this.dampingFactor);
        } else {
            this.sphericalDelta.set(0, 0, 0);
            this.panOffset.set(0, 0, 0);
        }
        this.scale = 1;
        return true;
    }

    /** Orbit by angles in radians (what mouse dragging does). */
    rotate(deltaTheta: number, deltaPhi: number): void {
        this.sphericalDelta.theta -= deltaTheta;
        this.sphericalDelta.phi -= deltaPhi;
    }
    /** Dolly: factors below 1 move closer. */
    dolly(factor: number): void { this.scale *= factor; }
    /** Pan by world-space distances along the camera's right and up axes. */
    pan(right: number, up: number): void {
        const m = this.object.matrixWorld.elements;
        this.panOffset.x += m[0] * right + m[4] * up;
        this.panOffset.y += m[1] * right + m[5] * up;
        this.panOffset.z += m[2] * right + m[6] * up;
    }

    private readInput(): void {
        const m = input.mouse;
        const height = display.height;
        const left = input.isMouseDown(1), right = input.isMouseDown(3), shift = input.isDown("Left Shift") || input.isDown("Right Shift");
        if (this.enableRotate && left && !shift && (m.dx !== 0 || m.dy !== 0)) this.rotate((2 * Math.PI * m.dx * this.rotateSpeed) / height, (2 * Math.PI * m.dy * this.rotateSpeed) / height);
        if (this.enablePan && (right || (left && shift)) && (m.dx !== 0 || m.dy !== 0)) {
            const distance = new Vector3().copy(this.object.position).sub(this.target).length();
            const fov = (this.object as { fov?: number }).fov ?? 50;
            const perPixel = (2 * distance * Math.tan((fov * Math.PI) / 360)) / height * this.panSpeed;
            this.pan(-m.dx * perPixel, m.dy * perPixel);
        }
        if (this.enableZoom && m.wheelY !== 0) this.dolly(Math.pow(0.95, this.zoomSpeed * m.wheelY));
    }
}
