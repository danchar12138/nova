import {
    AmbientLight, Color, DirectionalLight, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, Ocean, PerspectiveCamera, PlaneGeometry, Renderer, Scene, rayTracingSupported,
} from "nova";
import { describe, expect, it, waitFrames } from "nova/test";

function halfToFloat(value: number): number {
    const exponent = (value >> 10) & 31;
    const mantissa = value & 1023;
    const sign = value & 0x8000 ? -1 : 1;
    if (exponent === 0) return sign * mantissa * 2 ** -24;
    return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

describe("FFT ocean receiver lighting", () => {
    it("shares the standalone FFT textures without a camera or shading pass", () => {
        const ocean = new Ocean(4, 0, [0,0,0], [0,0,0]);
        try {
            expect(() => ocean.updateWaves(1, NaN)).toThrow("deltaTime");
            const fields = ocean.updateWaves(1, 1/60);
            expect(fields.length).toBe(2);
            expect(fields[0]!.displacement.width).toBe(256);
            expect(ocean.updateWaves(1, 1/60)[1]!.slope).toBe(fields[1]!.slope);
        } finally { ocean.dispose(); }
    });
    it("rejects invalid inputs, missing receiver data and excess live impulses", () => {
        const o = new Ocean(0, 0, [0, 0, 0], [0, 0, 0]);
        expect(o.foam).toBe(0);
        expect(o.caustics).toBe(0);
        expect(() => o.apply({ perspective: false } as never, null as never)).toThrow("perspective");
        o.caustics = 1;
        expect(() => o.apply({ perspective: true } as never, null as never)).toThrow("ray queries");
        o.caustics = NaN;
        expect(() => o.apply({ perspective: true } as never, null as never)).toThrow("finite");
        const push = () => o.disturb(0, 0, 0.1, 1, 1, 1);
        for (let i = 0; i < 16; i++) push();
        expect(push).toThrow("16 live");
        o.waveTime = 1;
        push();
    });
    it("disturbance changes the water and expires at the authored time", async () => {
        const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
        const ocean = renderer.effects.add(new Ocean(0, 0, [0, 0, 0], [0, 0, 0])), scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.1, 100);
        camera.position.set(0, 2, 1); camera.lookAt(0, 0, 0);
        const sun = new DirectionalLight(0xffffff, 5); sun.position.set(0, 2, -1); scene.add(sun);
        ocean.waveScale = ocean.choppy = ocean.timeScale = ocean.caustics = ocean.foam = 0;
        ocean.seaLevel = 0;
        expect(ocean.wetnessAt(0.1, 0.2)).toBe(0.5);
        const sample = async () => {
            renderer.render(scene, camera);
            const image = await renderer.outputTexture.read();
            const pixels = new Uint8Array(image.data);
            return JSON.stringify(Array.from({ length: 32 }, (_, y) => Array.from(pixels.subarray(y * image.rowPitch, y * image.rowPitch + 128))));
        };
        try {
            const still = await sample();
            ocean.disturb(0, 0, 0.12, 0.25, 1, 1);
            ocean.waveTime = 0.4;
            expect((await sample()) !== still).toBe(true);
            ocean.waveTime = 1;
            expect(await sample() === still).toBe(true);
        } finally { renderer.dispose(); }
    });
    (rayTracingSupported() ? it : it.skip)("transmits sun at oblique angles, preserves ambient light and emission, and respects receiver shadows", async () => {
        const renderer = new Renderer({ width: 64, height: 64, present: false });
        renderer.mode = "raster";
        renderer.antialiasing = "none";
        renderer.gi.enabled = false;
        renderer.ao.enabled = false;
        renderer.rayTracedReflections = false;
        renderer.rayTracedShadows = false;
        renderer.ssr.enabled = false;
        const scene = new Scene();
        const sun = new DirectionalLight(0xffffff, 1);
        sun.position.set(0, 10, 0);
        scene.add(sun);
        const floor = new Mesh(new PlaneGeometry(100, 100), new MeshPhysicalMaterial({ color: new Color(1, 1, 1), roughness: 1, specularIntensity: 0 }));
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = -4;
        scene.add(floor);
        floor.receiveShadow = true;
        const camera = new PerspectiveCamera(45, 1, 0.01, 100);
        camera.position.set(0, -2, 1);
        camera.lookAt(0, -4, 0);
        const ocean = renderer.effects.add(new Ocean(0, 0, [0, 0, 0], [0, 0, 0]));
        ocean.waveScale = 0;
        ocean.choppy = 0;
        ocean.absorption = [0, 0, 0];
        ocean.scatterColor = [0, 0, 0];
        ocean.foam = 0;
        ocean.timeScale = 0;
        const read = async (strength: number): Promise<number> => {
            ocean.caustics = strength;
            renderer.render(scene, camera);
            await waitFrames(3);
            renderer.render(scene, camera);
            const image = await renderer.sceneColor.read();
            const data = new DataView(image.data);
            let total = 0;
            for (let y = 28; y < 36; y++) {
                for (let x = 28; x < 36; x++) total += halfToFloat(data.getUint16(y * image.rowPitch + x * 8, true));
            }
            return total / 64;
        };
        try {
            const original = await read(0);
            const transmitted = await read(1);
            const fresnel = ((1.33 - 1) / (1.33 + 1)) ** 2;
            expect(original).toBeGreaterThan(0.1);
            expect(Math.abs(transmitted / original - (1 - fresnel))).toBeLessThan(0.003);
            sun.castShadow = true;
            floor.castShadow = true;
            for (const depth of [3, 5, 7]) {
                floor.position.y = -depth;
                camera.position.set(0, -1, 1);
                camera.lookAt(0, -depth, 0);
                const air = await read(0);
                const water = await read(1);
                expect(Math.abs(water / air - (1 - fresnel))).toBeLessThan(0.003);
            }
            floor.castShadow = false;
            sun.castShadow = false;
            floor.position.y = -4;
            camera.position.set(0, -2, 1);
            camera.lookAt(0, -4, 0);
            // Snell's law and Fresnel transmission determine horizontal irradiance for each sun angle.
            for (const cosine of [0.8, 0.3]) {
                sun.position.set(Math.sqrt(1 - cosine * cosine) * 10, cosine * 10, 0);
                const air = await read(0);
                const water = await read(1);
                const cosT = Math.sqrt(1 - (1 - cosine * cosine) / (1.33 * 1.33));
                const rs = (cosine / 1.33 - cosT) / (cosine / 1.33 + cosT);
                const rp = (cosine - cosT / 1.33) / (cosine + cosT / 1.33);
                const expected = 1 - (rs * rs + rp * rp) / 2;
                expect(Math.abs(water / air - expected)).toBeLessThan(0.004);
            }
            // The altered direction also changes irradiance on tilted receivers.
            sun.position.set(8, 6, 0);
            const tilt = 0.3;
            floor.rotation.set(-Math.PI / 2, tilt, 0);
            const nx = Math.sin(tilt);
            const ny = Math.cos(tilt);
            const eta = 1 / 1.33;
            const cosT = Math.sqrt(1 - (0.8 * eta) ** 2);
            const rs = (eta * 0.6 - cosT) / (eta * 0.6 + cosT);
            const rp = (0.6 - eta * cosT) / (0.6 + eta * cosT);
            const expectedTilted = 0.6 / cosT * (1 - (rs * rs + rp * rp) / 2)
                * (nx * 0.8 * eta + ny * cosT) / (nx * 0.8 + ny * 0.6);
            const tiltedAir = await read(0);
            const tiltedWater = await read(1);
            expect(Math.abs(tiltedWater / tiltedAir - expectedTilted)).toBeLessThan(0.004);
            floor.rotation.set(-Math.PI / 2, 0, 0);
            sun.position.set(0, 10, 0);
            const ambient = new AmbientLight(0xffffff, 0.6);
            scene.add(ambient);
            sun.intensity = 0;
            const ambientAir = await read(0);
            const ambientWater = await read(1);
            expect(ambientAir).toBeGreaterThan(0.05);
            expect(Math.abs(ambientWater - ambientAir)).toBeLessThan(0.001);
            sun.intensity = 1;
            const mixedAir = await read(0);
            const mixedWater = await read(1);
            expect(Math.abs((mixedWater - ambientWater) / (mixedAir - ambientAir) - (1 - fresnel))).toBeLessThan(0.004);
            scene.remove(ambient);
            ocean.absorption = [0.12, 0, 0];
            const absorbedAir = await read(0);
            const absorbedWater = await read(1);
            expect(Math.abs(absorbedWater / absorbedAir - (1 - fresnel) * Math.exp(-0.12 * 4))).toBeLessThan(0.004);
            ocean.absorption = [0, 0, 0];
            // A small submerged caster shades the receiver without covering the camera's view.
            const blocker = new Mesh(new PlaneGeometry(1.6, 1.6), floor.material);
            blocker.rotation.x = -Math.PI / 2;
            blocker.position.y = -3;
            blocker.castShadow = true;
            scene.add(blocker);
            renderer.rayTracedShadows = true;
            sun.castShadow = true;
            camera.position.set(0, -2, 4);
            camera.lookAt(0, -4, 0);
            const shadowed = await read(1);
            scene.remove(blocker);
            const illuminated = await read(1);
            expect(shadowed).toBeLessThan(illuminated * 0.1);
            blocker.geometry.dispose();
            floor.material = new MeshBasicMaterial({ color: new Color(0.3, 0.6, 0.9) });
            const unlitOriginal = await read(0);
            const unlitTransmitted = await read(1);
            expect(Math.abs(unlitTransmitted - unlitOriginal)).toBeLessThan(0.001);
        } finally {
            renderer.dispose();
            floor.geometry.dispose();
        }
    });
});
