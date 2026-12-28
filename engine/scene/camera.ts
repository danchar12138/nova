// Cameras. The projection is nova's: infinite far plane, reverse Z. `far` exists for Three.js compatibility
// and only limits culling.
import { Matrix4, Vector3 } from "../math";
import { Object3D } from "./object3d";

/** Base class of cameras. A camera looks down its local -Z axis.
 * @example const camera: Camera = new PerspectiveCamera();
 */
export class Camera extends Object3D {
    readonly isCamera = true;
    /** World -> view. Valid after `updateMatrixWorld()`. */
    readonly matrixWorldInverse = new Matrix4();
    readonly projectionMatrix = new Matrix4();
    readonly projectionMatrixInverse = new Matrix4();

    constructor() {
        super();
        this.type = "Camera";
    }
    updateMatrixWorld(force = false): void {
        super.updateMatrixWorld(force);
        this.matrixWorldInverse.copy(this.matrixWorld).invert();
    }
    updateWorldMatrix(updateParents: boolean, updateChildren: boolean): void {
        super.updateWorldMatrix(updateParents, updateChildren);
        this.matrixWorldInverse.copy(this.matrixWorld).invert();
    }
}

/** Perspective camera (透视投影). `fov` is the vertical field of view (垂直视野角度) in degrees. After edits call {@link PerspectiveCamera.updateProjectionMatrix}.
 *
 * @effect 同样大小的物体离镜头越远，看起来就越小。Objects of the same size appear smaller the farther they are from the camera.
 */
export class PerspectiveCamera extends Camera {
    readonly isPerspectiveCamera = true;

    /** @param fov vertical field of view, degrees. @param near near plane, meters. @param far culling distance, meters. */
    constructor(public fov = 50, public aspect = 1, public near = 0.1, public far = 2000) {
        super();
        this.type = "PerspectiveCamera";
        this.updateProjectionMatrix();
    }
    /** Call after changing fov, aspect or near. */
    updateProjectionMatrix(): void {
        this.projectionMatrix.makePerspectiveInfiniteReverseZ((this.fov * Math.PI) / 180, this.aspect, this.near);
        this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
    }
}

/** Orthographic projection (正交投影，远近物体保持相同投影比例，远处与近处等大). `left/right/top/bottom` are view-space extents in meters.
 *
 * Parallel view rays keep planar mirror scale and directional highlights independent of camera distance.
 * For scene reflections use {@link Renderer.rayTracedReflections}. Screen-space reflections require perspective.
 * @effect 物体沿视线远离镜头时，在画面中仍保持原来的大小。An object moving away along the viewing direction keeps the same size on screen.
 */
export class OrthographicCamera extends Camera {
    readonly isOrthographicCamera = true;

    constructor(public left = -1, public right = 1, public top = 1, public bottom = -1, public near = 0.1, public far = 2000) {
        super();
        this.type = "OrthographicCamera";
        this.updateProjectionMatrix();
    }
    updateProjectionMatrix(): void {
        this.projectionMatrix.makeOrthographicReverseZ(this.left, this.right, this.top, this.bottom, this.near, this.far);
        this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
    }
}

/**
 * World-space position of a camera.
 *
 * @example
 * const eye = cameraPosition(camera);   // from camera.matrixWorld
 */
export function cameraPosition(camera: Camera, target = new Vector3()): Vector3 {
    return target.setFromMatrixPosition(camera.matrixWorld);
}
