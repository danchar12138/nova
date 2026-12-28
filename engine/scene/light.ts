// Lights with physical units: directional = illuminance in lux, point/spot = luminous intensity in candela
// (`power` in lumens is an alternative), ambient/hemisphere = illuminance in lux of a uniform sky.
import { Color, Vector2, Vector3 } from "../math";
import type { GpuTexture } from "../gpu";
import { Object3D } from "./object3d";

/** Base class of lights. A light faces its local -Z axis.
 * @example const source: Light = new PointLight(0xffffff, 1);
 */
export class Light extends Object3D {
    readonly isLight = true;
    color: Color;
    /** Unit depends on the light type; see each subclass. */
    intensity: number;
    /**
     * IES photometric profile (see `parseIes`): shapes the intensity by direction around the light's axis. The light's `intensity` is the
     * peak intensity in candela. Point, spot and rectangle lights.
     */
    ies: { readonly texture: GpuTexture } | null = null;
    /**
     * Projected texture (cookie, gobo) of a spot light: the red channel multiplies the light inside the cone (clamp to edge, black outside).
     * Animate it with `lightFunction` or by replacing the texture each frame.
     *
     * @effect 给聚光灯加上黑白图案后，白色区域透光，黑色区域在光斑中留下暗纹。A black and white pattern on a spotlight lets light through the white areas and leaves dark shapes under the black ones.
     */
    cookie: GpuTexture | null = null;
    /**
     * Light function: called every frame with the time in seconds, returns a multiplier of the light's intensity (flicker, pulse, day
     * cycles). The multiplier is applied on top of `intensity`.
     *
     * @effect 亮度随时间周期性起伏时，灯光照到的表面会一明一暗。A repeating rise and fall in light intensity makes illuminated surfaces pulse between bright and dim.
     * @example
     * lamp.lightFunction = (t) => 0.8 + 0.2 * Math.sin(t * 20);
     */
    lightFunction: ((seconds: number) => number) | null = null;

    constructor(color: number | string | Color = 0xffffff, intensity = 1) {
        super();
        this.type = "Light";
        this.color = new Color(color);
        this.intensity = intensity;
    }

    /**
     * World direction the light travels. Directional and spot lights shine from their position toward `target` (as in Three.js,
     * the default target sits at the origin); a light whose position equals its target, or that has no target, uses its -Z axis.
     */
    getLightDirection(out = new Vector3()): Vector3 {
        const target = (this as unknown as { target?: Object3D }).target;
        if (target) {
            this.getWorldPosition(out);
            out.negate().add(target.getWorldPosition(new Vector3()));
            if (out.lengthSq() > 1e-12) return out.normalize();
        }
        return this.getWorldDirection(out);
    }

    /** Aims the light at a world point: turns it and, for lights with a `target`, moves the target there. */
    override lookAt(x: number | Vector3, y = 0, z = 0): this {
        const target = (this as unknown as { target?: Object3D }).target;
        if (target && !target.parent) { if (typeof x === "number") target.position.set(x, y, z); else target.position.copy(x); }
        return super.lookAt(x, y, z);
    }
}

/** Light from infinitely far away (directional, 方向光, 平行光). `intensity` is illuminance in lux; direct sun is about 100000. Shines from its position toward `target`. */
export class DirectionalLight extends Light {
    readonly isDirectionalLight = true;
    target = new Object3D();
    /** Angular diameter of the light source in radians (sun: 0.0093); drives shadow softness.
     * 混合光追下非零直径的太阳软阴影自动重建。用 {@link GraphicsSnapshot.sunShadowReconstruction} 核对当帧路径，零直径保留硬边。 */
    angularSize = 0.0093;
    /** Camera cascades when `castShadow` is true. 级联阴影闪烁时，从 {@link GraphicsSnapshot.shadowMaps} 核对实际覆盖与每纹素米数。
     * {@link fitShadowCascades} uses the same settings independently of castShadow. */
    shadow = {
        /** Square resolution in texels. Use mapSize.setScalar(side), 2..16384 for GPU maps. */
        mapSize: new Vector2(2048, 2048),
        /** Shadow grid angle in radians about the light axis. Default π/8 spreads thin vertical edges
         * across rows at the same resolution. Use 0 for the unrotated basis. See {@link fitShadowCascades}. */
        rotation: Math.PI / 8,
        /** Extra normal offset in texels. 阴影偏移随斜射角放大。Per-texel slope correction already follows the receiving plane. */
        normalBias: 0,
        /** Offset toward the light, in texels. Excess separates near shadows. See {@link GraphicsSnapshot.shadowMaps}. */
        bias: 0.25,
        /** Automatic coverage in meters, capped by camera.far. Used only when splits is null. */
        distance: 150,
        /** Increasing camera depths in meters beyond camera.near, one per map. The last sets coverage directly.
         * Null selects four splits through distance (35% uniform + 65% logarithmic). Each map costs
         * 4 × side² depth bytes per set and one cull and draw. See {@link Renderer.shadowCascades}. */
        splits: null as readonly number[] | Float32Array | Float64Array | null,
        /** Fraction [0,1] of each non-final cascade used to blend into the next. Zero uses one map per receiver. */
        transition: 0.1,
        /** 阴影边缘柔化，半影半径倍率。Penumbra scale: 1 = physical (PCSS, blocker distance times the light's angular size), 0 = fixed 4x4 comparisons. See {@link DirectionalShadowMaps}. */
        softness: 1,
        /** Widest penumbra the filter reaches, in shadow texels. */
        maxPenumbra: 12,
        /** Length of the screen space contact shadow ray toward the light, meters (0 = no contact shadows). */
        contactLength: 0.6,
        /** Occluders thicker than this along the view ray do not cast contact shadows, meters. */
        contactThickness: 0.25,
    };
    constructor(color: number | string | Color = 0xffffff, intensity = 3) {
        super(color, intensity);
        this.type = "DirectionalLight";
        this.castShadow = false;
    }
}

/** A point light (点光源, 照明). `intensity` is in candela; setting `power` converts from lumens (power = 4 pi * intensity, e.g. 800 lm is about 64 cd isotropic).
 *
 * @effect 灯从一点向四周照亮物体，离灯越远的表面受到的光照越弱。Light spreads in all directions from one point and falls off on more distant surfaces.
 */
export class PointLight extends Light {
    readonly isPointLight = true;
    /** Light is cut off beyond this distance in meters; 0 means no cutoff (physical inverse-square falloff only). */
    distance: number;
    /** Radius in metres; zero is a point. Reference direct lighting samples an outward-emitting
     * sphere with radiance intensity / (pi * radius²) outside it, zero at or inside it.
     * @example
     * const lamp = new PointLight(0xffffff, 64); lamp.radius = 0.04;
     */
    radius = 0;
    constructor(color: number | string | Color = 0xffffff, intensity = 1, distance = 0) {
        super(color, intensity);
        this.type = "PointLight";
        this.distance = distance;
    }
    get power(): number { return this.intensity * 4 * Math.PI; }
    set power(lumens: number) { this.intensity = lumens / (4 * Math.PI); }
}

/** A spot light (聚光灯, 光锥半角). `intensity` in candela (e.g. 750 cd gives about 21 lx at 6 m on-axis), `angle` is the cone half-angle in radians.
 *
 * @effect 聚光灯对准墙面时，缩小光束角度会让墙上的光斑变小。Narrowing a spotlight aimed at a wall shrinks the pool of light on it.
 */
export class SpotLight extends Light {
    readonly isSpotLight = true;
    target = new Object3D();
    distance: number;
    angle: number;
    /** 0..1: fraction of the cone over which the light fades at the edge. */
    penumbra: number;
    /** Emitting radius in metres as for PointLight. Reference applies the beam profile toward
     * the receiver from the centre, before sampling the sphere for shadows and transport.
     * @example
     * const spot = new SpotLight(0xffffff, 750); spot.radius = 0.025;
     */
    radius = 0;
    constructor(color: number | string | Color = 0xffffff, intensity = 1, distance = 0, angle = Math.PI / 3, penumbra = 0) {
        super(color, intensity);
        this.type = "SpotLight";
        this.distance = distance;
        this.angle = angle;
        this.penumbra = penumbra;
    }
    get power(): number { return this.intensity * Math.PI * 4; }
    set power(lumens: number) { this.intensity = lumens / (Math.PI * 4); }
}

/** Uniform ambient light (环境光). `intensity` is the illuminance in lux of a uniform sky (use an environment map for realistic ambient). */
export class AmbientLight extends Light {
    readonly isAmbientLight = true;
    constructor(color: number | string | Color = 0xffffff, intensity = 1) {
        super(color, intensity);
        this.type = "AmbientLight";
    }
}

/** Sky/ground ambient light (半球光). surfaces facing up receive `color`, facing down `groundColor`. */
export class HemisphereLight extends Light {
    readonly isHemisphereLight = true;
    groundColor: Color;
    constructor(skyColor: number | string | Color = 0xffffff, groundColor: number | string | Color = 0xffffff, intensity = 1) {
        super(skyColor, intensity);
        this.type = "HemisphereLight";
        this.groundColor = new Color(groundColor);
    }
}

/**
 * A rectangular area light (矩形面光源) that emits from one side (or both with `twoSided`): `intensity` is the luminance of the surface in nits
 * (cd/m2, like Three.js RectAreaLight); `power` converts from lumens. The light faces its local -Z axis; `width` runs along local X,
 * `height` along local Y. Shading is exact for diffuse and a representative point approximation for specular.
 */
export class RectAreaLight extends Light {
    readonly isRectAreaLight = true;
    /** Size along the local X axis, meters. */
    width: number;
    /** Size along the local Y axis, meters. */
    height: number;
    /** Emit from the back side as well. */
    twoSided = false;
    constructor(color: number | string | Color = 0xffffff, intensity = 1, width = 1, height = 1) {
        super(color, intensity);
        this.type = "RectAreaLight";
        this.width = width;
        this.height = height;
    }
    /** Luminous flux in lumens of a Lambertian emitter: pi * luminance * area (times 2 when two sided). */
    get power(): number { return this.intensity * Math.PI * this.width * this.height * (this.twoSided ? 2 : 1); }
    set power(lumens: number) { this.intensity = lumens / (Math.PI * this.width * this.height * (this.twoSided ? 2 : 1)); }
}
