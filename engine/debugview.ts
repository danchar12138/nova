// Debug visualization of the gameplay systems: physics shapes, navigation meshes, skeletons and audio sources are
// drawn as lines over the finished image. The lines go into the renderer's UI layer, so they stay crisp under upscaling.
//
//   const view = new DebugView(renderer);
//   onFrame(() => {
//       view.physics(physics);          // collects the lines of this frame
//       view.nav(navMesh);
//       renderer.render(scene, camera);
//       view.render(camera);            // draws them (clears the UI layer first)
//   });

import { DebugDraw, type Rgba } from "./debugdraw";
import { TextureUsage, createTexture, type GpuTexture } from "./gpu";
import type { Animator } from "./anim";
import type { AudioSystem } from "./audio";
import type { NavMesh } from "./nav";
import type { Physics, Vec3 } from "./physics";
import type { Renderer } from "./render";
import { Matrix4, Vector3 } from "./math";
import type { Camera } from "./scene";

/** Draws debug lines in world space into the renderer's UI layer.
 * @example const view = new DebugView(renderer);
 */
export class DebugView {
    readonly draw: DebugDraw;
    private readonly maxLines: number;
    private lineCount = 0;
    private warned = false;
    private texture: GpuTexture | undefined;

    /** @param options.maxLines capacity per frame (default 65536); more lines are dropped with a warning. */
    constructor(private readonly renderer: Renderer, options: { maxLines?: number } = {}) {
        this.maxLines = options.maxLines ?? 65536;
        this.draw = new DebugDraw({ maxLines: this.maxLines });
    }

    /** Adds one line in world space (metres). */
    line(a: Vec3, b: Vec3, color: Rgba = [1, 1, 1, 1]): void {
        if (this.lineCount >= this.maxLines) {
            if (!this.warned) {
                this.warned = true;
                console.warn(`DebugView: more than ${this.maxLines} lines in one frame; the rest is dropped (raise options.maxLines)`);
            }
            return;
        }
        this.lineCount++;
        this.draw.line(a, b, color);
    }

    /** Adds lines from `{ positions, colors }` as returned by `Physics.debugLines`, `NavMesh.debugLines`, ... (colors are 0xAABBGGRR). */
    lines(data: { positions: ArrayLike<number>; colors: ArrayLike<number> }): void {
        const { positions, colors } = data;
        for (let i = 0; i < colors.length; i++) {
            const c = colors[i]!;
            this.line([positions[i * 6]!, positions[i * 6 + 1]!, positions[i * 6 + 2]!], [positions[i * 6 + 3]!, positions[i * 6 + 4]!, positions[i * 6 + 5]!], [(c & 255) / 255, ((c >> 8) & 255) / 255, ((c >> 16) & 255) / 255, 1]);
        }
    }

    /** Show collision shapes (绘制碰撞范围) within `radius` metres of `center` and all constraints.
     *
     * @effect 调试画面用线框勾出指定范围内的碰撞形状，便于对照模型轮廓。The debug overlay outlines collision shapes in the chosen area so their edges can be compared with the models.
     */
    physics(world: Physics, center: Vec3 = [0, 0, 0], radius = 60): void {
        this.lines(world.debugLines(center, radius));
    }

    /** Adds the polygon outlines of a navigation mesh. */
    nav(mesh: NavMesh): void {
        this.lines(mesh.debugLines());
    }

    /** Adds the bones of an animated character: a line from every node to its parent and a marker at each joint. `root` is the character's world matrix (elements, column-major).
     *
     * @effect 角色播放动作时，调试画面中的黄色关节点和骨骼连线随姿势一起变化。As the character animates, yellow joint markers and connecting lines follow the pose in the debug overlay.
     */
    skeleton(animator: Animator, root?: ArrayLike<number>, color: Rgba = [0.2, 1, 0.4, 1]): void {
        const names = animator.skeleton.names;
        const parents = animator.skeleton.parents;
        const world: Vec3[] = [];
        const m = new Matrix4(), r = root ? new Matrix4().fromArray(root) : new Matrix4();
        const p = new Vector3();
        for (let i = 0; i < names.length; i++) {
            animator.boneMatrix(i, m);
            p.setFromMatrixPosition(m).applyMatrix4(r);
            world.push([p.x, p.y, p.z]);
        }
        for (let i = 0; i < names.length; i++) {
            if (parents[i]! >= 0) this.line(world[parents[i]!]!, world[i]!, color);
            this.marker(world[i]!, 0.03, [1, 0.9, 0.2, 1]);
        }
    }

    /** Adds a marker at every playing spatial source (green clear, red occluded), a line to the listener and a marker at the listener.
     *
     * @effect 声源与听者之间的遮挡越强，调试画面中声源标记和连线的颜色就越接近红色。As more sound is blocked, the source marker and its line to the listener shift from green toward red.
     */
    audio(system: AudioSystem): void {
        const l = system.listenerPosition;
        this.marker(l, 0.25, [0.4, 0.7, 1, 1]);
        for (const s of system.playingSources) {
            const p = s.position;
            if (!p || !s.spatial) continue;
            const i = s.info;
            const color: Rgba = [i.occlusion, 1 - i.occlusion, 0.2, 1];
            this.marker(p, 0.3, color);
            this.line(l, p, [color[0], color[1], color[2], 0.6]);
        }
    }

    /** Adds a cross at a point: use it for audio sources, targets, waypoints. */
    marker(position: Vec3, size = 0.3, color: Rgba = [1, 1, 0, 1]): void {
        const [x, y, z] = position;
        this.line([x - size, y, z], [x + size, y, z], color);
        this.line([x, y - size, z], [x, y + size, z], color);
        this.line([x, y, z - size], [x, y, z + size], color);
    }

    /**
     * Draws the collected lines as seen by `camera` and clears the list. Without `target` the view owns the UI layer
     * (`renderer.ui`): it is cleared first. With a `target` (for example your HUD texture) the lines are drawn over its content.
     */
    render(camera: Camera, target?: GpuTexture): void {
        let t = target;
        if (!t) {
            this.texture ??= createTexture({ width: this.renderer.width, height: this.renderer.height, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "debug view" });
            this.texture.clear([0, 0, 0, 0]);
            this.renderer.ui = this.texture;
            t = this.texture;
        }
        camera.updateWorldMatrix(true, false);
        const v = camera.matrixWorldInverse.elements;
        const p = camera.projectionMatrix.elements;
        const m = new Array<number>(16);
        for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
                let s = 0;
                for (let k = 0; k < 4; k++) s += p[k * 4 + r]! * v[c * 4 + k]!;
                m[c * 4 + r] = s;
            }
        }
        this.draw.render(t, m);
        this.lineCount = 0;
    }

    /** Releases the GPU resources. */
    dispose(): void {
        this.draw.dispose();
        this.texture?.dispose();
    }
}
