// Projected decals: a box in the scene that paints a texture onto the surfaces inside it (bullet holes, dirt, road markings, blood).
import { Color } from "../math";
import { Object3D } from "./object3d";
import type { Texture } from "./texture";

/**
 * A decal: the box `width` x `height` x `depth` meters around the object's position projects `map` along its local -Z axis onto every
 * opaque surface inside the box. The image is laid out along the local X (u) and Y (v) axes, so a decal on a floor is rotated `-90 deg`
 * around X, like a plane. Decals are applied when the surface is shaded (clustered by screen tile), they change base color, normal,
 * roughness, metalness and emission, and cost nothing for pixels outside every box.
 *
 * Decals are a raster feature: the reference path tracer (`renderer.mode = "reference"`) does not draw them.
 *
 * @effect 把图案投射到地面或墙上留下印迹，不修改原物体的网格。Project a mark onto a floor or wall without editing its mesh.
 * @example
 * const hole = new Decal({ map: bulletTexture, normalMap: bulletNormal, width: 0.3, height: 0.3, depth: 0.4 });
 * hole.position.copy(hit.point);
 * hole.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), hit.normal);   // local +Z points out of the wall
 * scene.add(hole);
 */
export class Decal extends Object3D {
    readonly isDecal = true;
    /** Color and opacity (alpha channel) of the decal; sRGB textures are decoded to linear. */
    map: Texture | null;
    /** Tangent-space normal map, blended into the surface normal where the decal is opaque. */
    normalMap: Texture | null;
    /** Size of the box along the local X axis (image width), meters. */
    width: number;
    /** Size along the local Y axis (image height), meters. */
    height: number;
    /** Size along the projection axis, meters: surfaces farther than half of it from the decal plane are not painted. */
    depth: number;
    /** Multiplies the texture color. */
    color = new Color(1, 1, 1);
    /** Overall opacity, 0..1. */
    opacity = 1;
    /** Roughness where the decal is opaque, 0..1; null keeps the surface's roughness. */
    roughness: number | null = null;
    /** Metalness where the decal is opaque, 0..1; null keeps the surface's metalness. */
    metalness: number | null = null;
    /** Emitted light (linear color times `emissiveIntensity` nits) added where the decal is opaque. */
    emissive = new Color(0, 0, 0);
    emissiveIntensity = 1;
    /** Strength of the normal map, 0..2. */
    normalScale = 1;
    /**
     * Surfaces turned away from the projection axis by more than this angle (radians) are not painted; the paint fades out over the last
     * quarter of it. Prevents stretching on walls perpendicular to the decal.
     */
    maxAngle = (75 * Math.PI) / 180;
    /** Decals are drawn in ascending `order` (a larger one lies on top). */
    order = 0;

    constructor(options: {
        map?: Texture | null; normalMap?: Texture | null; width?: number; height?: number; depth?: number; color?: Color | number | string;
        opacity?: number; roughness?: number | null; metalness?: number | null; emissive?: Color | number | string; emissiveIntensity?: number;
    } = {}) {
        super();
        this.type = "Decal";
        this.map = options.map ?? null;
        this.normalMap = options.normalMap ?? null;
        this.width = options.width ?? 1;
        this.height = options.height ?? 1;
        this.depth = options.depth ?? 1;
        if (options.color !== undefined) this.color = new Color(options.color);
        this.opacity = options.opacity ?? 1;
        this.roughness = options.roughness ?? null;
        this.metalness = options.metalness ?? null;
        if (options.emissive !== undefined) this.emissive = new Color(options.emissive);
        this.emissiveIntensity = options.emissiveIntensity ?? 1;
    }
}
