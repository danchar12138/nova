import { Matrix4, Vector3 } from "../math";
import { AmbientLight, DirectionalLight, HemisphereLight, type Light, PointLight, RectAreaLight, SpotLight } from "../scene/light";
import type { Camera } from "../scene/camera";
import { BufferUsage, GpuBuffer, createBuffer } from "../gpu";
import { NovaError } from "../errors";
import { FRAME_DATA_FLOATS, LIGHT_FLOATS, growBuffer } from "./gpuscene";
import { ENV_DATA_BYTES } from "./environment";
import { DirectionalShadowMaps, SHADOW_DATA_FLOATS } from "./shadows";

/** @internal Shared with the renderer. The first directional light occupies FrameData. */
export function packLights(lights: readonly Light[], seconds: number, atmosphereSun?: DirectionalLight | null) {
    const localLights = lights.filter((l) => l instanceof PointLight || l instanceof SpotLight || l instanceof RectAreaLight || (l instanceof DirectionalLight));
    let sun: DirectionalLight | null = null;
    const lightFloats = new Float32Array(Math.max(1, localLights.length) * LIGHT_FLOATS);
    const lightUints = new Uint32Array(lightFloats.buffer);
    let lightCount = 0;
    let shadowCasters = false;
    const ambient = new Vector3(), ambientGround = new Vector3();
    for (const light of lights) {
        if (light === atmosphereSun) continue;
        if (light instanceof AmbientLight) {
            const a = new Vector3(light.color.r, light.color.g, light.color.b).multiplyScalar(light.intensity);
            ambient.add(a); ambientGround.add(a);
        }
        else if (light instanceof HemisphereLight) {
            ambient.add(new Vector3(light.color.r, light.color.g, light.color.b).multiplyScalar(light.intensity));
            ambientGround.add(new Vector3(light.groundColor.r, light.groundColor.g, light.groundColor.b).multiplyScalar(light.intensity));
        } else if (light instanceof DirectionalLight && !sun) sun = light;
        else if (light instanceof DirectionalLight || light instanceof PointLight || light instanceof SpotLight || light instanceof RectAreaLight) {
            const o = lightCount * LIGHT_FLOATS;
            const pos = light.getWorldPosition();
            const dir = light.getLightDirection();
            lightFloats[o] = pos.x; lightFloats[o + 1] = pos.y; lightFloats[o + 2] = pos.z;
            lightFloats[o + 3] = light instanceof DirectionalLight || light instanceof RectAreaLight ? 0 : light.distance;
            const fn = light.lightFunction ? light.lightFunction(seconds) : 1;
            const gain = light.intensity * (Number.isFinite(fn) ? fn : 1);
            lightFloats[o + 4] = light.color.r * gain; lightFloats[o + 5] = light.color.g * gain; lightFloats[o + 6] = light.color.b * gain;
            lightUints[o + 7] = light instanceof RectAreaLight ? 3 : light instanceof SpotLight ? 1 : light instanceof DirectionalLight ? 2 : 0;
            if (light instanceof RectAreaLight) {
                // The rectangle faces local -Z, its width runs along local X and its height along local Y.
                const facing = new Vector3(0, 0, -1).transformDirection(light.matrixWorld);
                lightFloats[o + 8] = facing.x; lightFloats[o + 9] = facing.y; lightFloats[o + 10] = facing.z;
                lightUints[o + 14] = light.twoSided ? 1 : 0;
                const rx = new Vector3(1, 0, 0).transformDirection(light.matrixWorld), ry = new Vector3(0, 1, 0).transformDirection(light.matrixWorld);
                lightFloats.set([rx.x, rx.y, rx.z, light.width / 2, ry.x, ry.y, ry.z, light.height / 2], o + 16);
                lightFloats[o + 3] = 0;
            } else if (light instanceof DirectionalLight) {
                // Directional light: the "direction" field is the direction toward the light, the shader treats type 2 specially.
                lightFloats[o + 8] = -dir.x; lightFloats[o + 9] = -dir.y; lightFloats[o + 10] = -dir.z;
            } else {
                lightFloats[o + 8] = dir.x; lightFloats[o + 9] = dir.y; lightFloats[o + 10] = dir.z;
            }
            if (light instanceof SpotLight) {
                const inner = light.angle * (1 - light.penumbra);
                lightFloats[o + 11] = Math.cos(light.angle); lightFloats[o + 12] = Math.cos(inner);
            }
            lightFloats[o + 13] = "radius" in light ? (light as PointLight).radius : 0;
            if (!(light instanceof RectAreaLight)) {
                // Frame for IES azimuth and cookie projection: any stable pair of axes around the light direction.
                const axis = new Vector3(lightFloats[o + 8]!, lightFloats[o + 9]!, lightFloats[o + 10]!).normalize();
                const ref = Math.abs(axis.y) > 0.99 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
                const rx = new Vector3().crossVectors(ref, axis).normalize(), ry = new Vector3().crossVectors(axis, rx);
                lightFloats.set([rx.x, rx.y, rx.z, 0, ry.x, ry.y, ry.z, 0], o + 16);
            }
            lightUints[o + 14] = (lightUints[o + 14]! & 1) | (!(light instanceof DirectionalLight) && light.castShadow ? 2 : 0);
            if (lightUints[o + 14]! & 2) shadowCasters = true;
            lightUints[o + 24] = light.ies ? light.ies.texture.srvIndex : 0xffffffff;
            lightUints[o + 25] = light.cookie && light instanceof SpotLight ? light.cookie.srvIndex : 0xffffffff;
            lightFloats[o + 26] = light instanceof SpotLight ? 1 / Math.tan(Math.max(light.angle, 1e-3)) : 1;
            lightCount++;
        }
    }
    return { sun, sunDirection: sun?.getLightDirection(), lightFloats, lightCount, shadowCasters, ambient, ambientGround };
}

/** @internal Unjittered projection, including lens shift and parallel camera depth interval. */
export function frameProjection(proj: Matrix4) {
    const e = proj.elements, perspective = e[11] === -1;
    const focal: [number, number] = [e[0]!, e[5]!];
    const projection: [number, number, number, number] = perspective ? [e[8]!, e[9]!, 0, 0]
        : [-e[12]!, -e[13]!, 1 / e[10]!, (e[14]! - 1) / e[10]!];
    return { focal, perspective, projection };
}

/** @internal Applies pixel jitter in place to a private projection copy. */
export function projectFrame(f: Float32Array, proj: Matrix4, view: Matrix4, jitter: readonly [number, number], width: number, height: number) {
    const jx = (2 * jitter[0]) / width, jy = (-2 * jitter[1]) / height;
    if (proj.elements[11] === -1) { proj.elements[8] -= jx; proj.elements[9] -= jy; } else { proj.elements[12] += jx; proj.elements[13] += jy; }
    const viewProjJ = new Matrix4().multiplyMatrices(proj, view);
    f.set(proj.elements, 16);
    f.set(viewProjJ.elements, 32);
    f.set(new Matrix4().copy(viewProjJ).invert().elements, 48);
}

/** @internal */
export function packView(f: Float32Array, camera: Camera, lighting: ReturnType<typeof packLights>, previous: Matrix4,
    width: number, height: number, jitter: readonly [number, number], prevJitter: readonly [number, number], scale: number) {
    const { sun, sunDirection, ambient, ambientGround } = lighting;
    f.set(camera.matrixWorldInverse.elements, 0);
    f.set(previous.elements, 64);
    const cam = new Vector3().setFromMatrixPosition(camera.matrixWorld);
    const near = "near" in camera && typeof camera.near === "number" ? camera.near : 0.1;
    f.set([cam.x, cam.y, cam.z, near], 80);
    f.set([width, height, 1 / width, 1 / height], 84);
    f.set([jitter[0], jitter[1], prevJitter[0], prevJitter[1]], 88);
    if (sun && sunDirection) {
        f.set([-sunDirection.x, -sunDirection.y, -sunDirection.z, sun.angularSize / 2], 92);
        f.set([sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity, 1], 96);
    } else {
        f.set([0, 1, 0, 0], 92);
        f.set([0, 0, 0, 0], 96);
    }
    f.set([ambient.x, ambient.y, ambient.z, 0], 100);
    f.set([ambientGround.x, ambientGround.y, ambientGround.z, scale], 116);
    return cam;
}

/** Camera and lighting input for one project-managed view. Dimensions in pixels, time in seconds. */
export interface RenderFrameOptions {
    width: number;
    height: number;
    frame: number;
    time?: number;
    /** Explicit list in evaluation order. First directional light is the sun. No light culling. */
    lights?: readonly Light[];
    /** Borrowed ShadowData and EnvData tables. Omit for no map shadows and no environment. */
    shadow?: GpuBuffer;
    env?: GpuBuffer;
    /** Linear multiplier before display conversion. Defaults to one. */
    exposureScale?: number;
}

/** FrameData and LightData for custom GPU passes. One owner per camera history. No targets or graph.
 * Borrowed results are overwritten on update. Supply consecutive frame numbers and reset fog on cuts.
 * @effect 把相机和灯光转成独立渲染阶段共用的帧数据。Pack camera and lighting data for independent rendering passes.
 * @example
 * const frames = new RenderFrame();
 * const view = frames.update(camera, { width, height, frame, lights: [sun], shadow: maps.dataBuffer });
 * fog.rayTracedSun = fog.localShadows = false;
 * const medium = fog.inject(view);
 * frames.dispose();
 */
export class RenderFrame {
    private readonly data = new Float32Array(FRAME_DATA_FLOATS);
    private readonly previous = new Matrix4();
    private last = -2;
    private frameBuffer: GpuBuffer | null = null;
    private lightBuffer: GpuBuffer | null = null;
    private emptyEnv?: GpuBuffer;
    private emptyMaps?: DirectionalShadowMaps;

    update(camera: Camera, options: RenderFrameOptions) {
        const { width, height, frame, lights = [], time = 0, exposureScale = 1 } = options;
        camera.updateWorldMatrix(true, false);
        const view = frameProjection(camera.projectionMatrix);
        const clip = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        if (![width, height].every(v => Number.isSafeInteger(v) && v > 0) || !Number.isInteger(frame) || frame < 0 || frame > 0xffffffff ||
            ![time, exposureScale, ...clip.elements, ...view.projection].every(v => Number.isFinite(Math.fround(v))) || exposureScale < 0 ||
            !view.focal.every(v => Math.fround(v) > 0) || !clip.determinant())
            throw new NovaError("NV-RENDER-0001", "RenderFrame requires positive pixel dimensions, uint32 frame, finite time, nonnegative exposure and invertible camera");
        if ((options.shadow && (options.shadow.disposed || options.shadow.stride !== SHADOW_DATA_FLOATS * 4 || !(options.shadow.usage & BufferUsage.Storage))) ||
            (options.env && (options.env.disposed || options.env.stride !== ENV_DATA_BYTES || !(options.env.usage & BufferUsage.Storage))))
            throw new NovaError("NV-RENDER-0001", "RenderFrame needs live ShadowData and EnvData storage tables when provided");
        for (const light of lights) light.updateWorldMatrix(true, false);
        const lighting = packLights(lights, time);
        const f = this.data, u = new Uint32Array(f.buffer);
        projectFrame(f, new Matrix4().copy(camera.projectionMatrix), camera.matrixWorldInverse, [0, 0], width, height);
        packView(f, camera, lighting, this.last === frame - 1 ? this.previous : clip, width, height, [0, 0], [0, 0], 1);
        f.set([1, 0, 0, exposureScale], 104);
        u[112] = lighting.lightCount; u[113] = frame; f[115] = time;
        this.frameBuffer = growBuffer(this.frameBuffer, f.byteLength, "nova frame", f.byteLength);
        this.frameBuffer.write(f);
        this.lightBuffer = growBuffer(this.lightBuffer, lighting.lightFloats.byteLength, "nova lights", LIGHT_FLOATS * 4);
        this.lightBuffer.write(lighting.lightFloats);
        if (!options.shadow && !this.emptyMaps) {
            this.emptyMaps = new DirectionalShadowMaps();
            this.emptyMaps.update([]);
        }
        if (!options.env && !this.emptyEnv) {
            const data = new Uint32Array(ENV_DATA_BYTES / 4);
            // No optional bindless tables (including the clustered light grid).
            for (const slot of [14, 15, 16, 17, 18, 19, 20, 24, 25, 26, 28, 29, 30, 31]) data[slot] = 0xffffffff;
            this.emptyEnv = createBuffer({ size: ENV_DATA_BYTES, stride: ENV_DATA_BYTES, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova empty environment" });
            this.emptyEnv.write(data);
        }
        this.previous.copy(clip);
        this.last = frame;
        return { ...view, frame, frameBuffer: this.frameBuffer, clipFromWorld: Float32Array.from(clip.elements),
            lights: this.lightBuffer, lightCount: lighting.lightCount, shadow: options.shadow ?? this.emptyMaps!.dataBuffer,
            env: options.env ?? this.emptyEnv!, tlas: null, rtSun: false, exposureScale };
    }

    dispose(): void {
        this.frameBuffer?.dispose(); this.lightBuffer?.dispose(); this.emptyMaps?.dispose(); this.emptyEnv?.dispose();
        this.frameBuffer = this.lightBuffer = null;
        this.emptyMaps = this.emptyEnv = undefined;
        this.last = -2;
    }
}
