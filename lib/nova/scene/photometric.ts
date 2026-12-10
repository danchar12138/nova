import { AmbientLight, DirectionalLight, Light, PointLight, RectAreaLight } from "./light";

/** Lighting conditions with representative photometric starting points, not site or fixture specifications. */
export type PhotometricPresetName = "sunny-noon" | "overcast" | "dusk" | "window" | "street-night";

/** Key light and exposure for a new scene using physical light values throughout. */
export interface PhotometricPreset {
    readonly key: Light;
    readonly fill: AmbientLight | null;
    /** Representative normal-facing subject illuminance in lux. */
    readonly meteredLux: number;
    /** Fixed multiplier on radiance (use with automatic and physical camera exposure off). */
    readonly exposure: number;
    /** Elevation of the direct sun above the horizon in degrees; null where there is no direct sun. */
    readonly sunElevation: number | null;
}

/**
 * Builds a light rig using lux for directional/ambient, cd/m2 for a window emitter, and candela for a street lamp.
 * Numbers are practical metering anchors for the stated geometry, not universal lighting requirements. Place and aim lights in the real scene;
 * use photometric emission/IBL consistently, not the legacy few-unit atmosphere. The overcast rig is isotropic diffuse fill, not a cloud simulator.
 *
 * @example
 * const light = createPhotometricPreset("street-night");
 * light.key.position.set(0, 6, 0);   // meters above the target pavement
 * scene.add(light.key);
 * if (light.fill) scene.add(light.fill);
 * renderer.autoExposure = renderer.physicalExposure = false;
 * renderer.toneMappingExposure = light.exposure;
 */
export function createPhotometricPreset(name: PhotometricPresetName): PhotometricPreset {
    const meter = (key: Light, fill: AmbientLight | null, meteredLux: number, sunElevation: number | null = null): PhotometricPreset =>
        ({ key, fill, meteredLux, exposure: Math.PI / meteredLux, sunElevation });
    if (name === "sunny-noon" || name === "dusk") {
        const sunset = name === "dusk", elevation = sunset ? 5 : 68, rad = elevation * Math.PI / 180;
        const key = new DirectionalLight(sunset ? 0xffb27e : 0xfff5e9, sunset ? 3500 : 95000);
        key.position.set(0, Math.sin(rad) * 50, Math.cos(rad) * 50);
        key.castShadow = true;
        const fill = new AmbientLight(sunset ? 0x9fb4e4 : 0xc7dfff, sunset ? 160 : 7000);
        return meter(key, fill, key.intensity * Math.sin(rad) + fill.intensity, elevation);
    }
    if (name === "overcast") return meter(new AmbientLight(0xe9f0ff, 5000), null, 5000);
    if (name === "window") {
        const key = new RectAreaLight(0xe9f1ff, 1800, 1.5, 1.5);
        key.position.set(0, 0, 3);   // the default -Z direction points at the subject
        const fill = new AmbientLight(0xffffff, 25);
        return meter(key, fill, 450 + 25);   // far-field estimate, E approximately L * A / d^2
    }
    const key = new PointLight(0xffd6a6, 750);
    key.position.y = 6;
    key.radius = 0.12;
    key.castShadow = true;
    const fill = new AmbientLight(0x9caed6, 0.1);
    return meter(key, fill, 750 / (6 * 6) + fill.intensity);
}
