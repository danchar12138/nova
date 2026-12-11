import { Atmosphere, BoxGeometry, Color, DirectionalLight, DoubleSide, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, OpenPBRMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, Vector3 } from "nova";
import { describe, expect, it, nextFrame } from "nova/test";

const imageSize = 16;
const zero = [0, 0, 0];

function fixture(upwards: boolean) {
    const renderer = new Renderer({ width: imageSize, height: imageSize, present: false });
    renderer.mode = "reference";
    renderer.reference.maxRadiance = 0;
    renderer.reference.maxBounces = 0;
    const scene = new Scene();
    const air = new Atmosphere();
    air.rayleigh = air.turbidity = air.ozone = air.starBrightness = 0;
    air.nightSky = [0, 0, 0];
    air.groundAlbedo = [0, 0, 0];
    air.sunIntensity = 2;
    air.sunAngularDiameter = 0.12;
    air.sunDirection.set(0, 1, 0);
    renderer.atmosphere = air;
    const camera = new PerspectiveCamera(0.05, 1, 0.001, 100);
    camera.position.set(0, 10, 0);
    camera.up.set(0, 0, 1);
    camera.lookAt(0, upwards ? 11 : 9, 0);
    return { renderer, scene, camera, air };
}

function half(bits: number): number {
    const exponent = (bits >> 10) & 31;
    if (exponent === 31) return Number.NaN;
    const value = (bits & 1023) / 1024;
    return (bits & 32768 ? -1 : 1) * (exponent ? (1 + value) * 2 ** (exponent - 15) : value * 2 ** -14);
}

async function measure(f: ReturnType<typeof fixture>, name: string, spp: number, expected?: readonly number[], tolerance?: number) {
    const { renderer, scene, camera } = f;
    renderer.reference.spp = spp;
    renderer.reference.samplesPerFrame = Math.min(64, spp);
    for (let i = 0; i < Math.ceil(spp / 64); i++) {
        if (i > 0) await nextFrame();
        renderer.render(scene, camera);
    }
    expect(renderer.reference.samples).toBe(spp);
    const readback = await renderer.sceneColor.read();
    expect(readback.format).toBe("RGBA16_FLOAT");
    const data = new DataView(readback.data);
    const mean = [0, 0, 0];
    for (let y = 0; y < imageSize; y++) for (let x = 0; x < imageSize; x++) for (let c = 0; c < 3; c++) {
        mean[c]! += half(data.getUint16(y * readback.rowPitch + x * 8 + c * 2, true)) / (imageSize * imageSize);
    }
    const error = expected ? Math.max(...mean.map((v, c) => Math.abs(v - expected[c]!))) : undefined;
    console.log(JSON.stringify({ name, spp, expected, mean, error, tolerance }));
    expect(mean.every(Number.isFinite)).toBe(true);
    if (error !== undefined) expect(error <= tolerance!).toBe(true);
    return mean;
}

// Separate Float64 midpoint integrator of the formal single Rayleigh/Mie scattering solution.
// The camera looks vertically (the pixel cone is 0.05°), so solar azimuth is symmetric at each
// altitude; integrate the finite solar disc in solid angle, not as a second environment map.
function singleScatter(air: Atmosphere, observerAltitude: number): number[] {
    const radius = air.planetRadius;
    const top = radius + air.atmosphereHeight;
    const rayleighHeight = air.rayleighScaleHeight, mieHeight = air.mieScaleHeight;
    const sigma = [0.005802, 0.013558, 0.0331].map((c) => c * air.rayleigh);
    const mieScatter = 0.003996 * air.turbidity;
    const mieExtinction = (0.003996 + 0.004440) * air.turbidity;
    const g = air.mieAnisotropy;
    const mu = air.sunDirection.y;
    const disc = Math.cos(air.sunAngularDiameter / 2);
    const directions = Array.from({ length: 8 * 12 }, (_, i) => {
        const cs = 1 - (Math.floor(i / 12) + 0.5) / 8 * (1 - disc);
        return mu * cs + Math.sqrt((1 - mu * mu) * (1 - cs * cs)) * Math.cos(2 * Math.PI * (i % 12) / 12);
    });
    const samples = 768;
    const step = (air.atmosphereHeight - observerAltitude) / samples;
    const output = [0, 0, 0];
    for (let i = 0; i < samples; i++) {
        const altitude = observerAltitude + (i + 0.5) * step;
        const r = radius + altitude;
        const densityR = Math.exp(-altitude / rayleighHeight);
        const densityM = Math.exp(-altitude / mieHeight);
        const columnR = rayleighHeight * (Math.exp(-observerAltitude / rayleighHeight) - densityR);
        const columnM = mieHeight * (Math.exp(-observerAltitude / mieHeight) - densityM);
        for (const cosine of directions) {
            const t = -r * cosine + Math.sqrt(top * top - r * r * (1 - cosine * cosine));
            let sunlightR = 0, sunlightM = 0;
            const solarStep = t / 384;
            for (let j = 0; j < 384; j++) {
                const s = (j + 0.5) * solarStep;
                const height = Math.sqrt(r * r + s * s + 2 * r * s * cosine) - radius;
                if (air.rayleigh > 0) sunlightR += Math.exp(-height / rayleighHeight) * solarStep;
                if (air.turbidity > 0) sunlightM += Math.exp(-height / mieHeight) * solarStep;
            }
            const phaseR = 3 * (1 + cosine * cosine) / (16 * Math.PI);
            const phaseM = 3 * (1 - g * g) * (1 + cosine * cosine) / (8 * Math.PI * (2 + g * g) * (1 + g * g - 2 * g * cosine) ** 1.5);
            for (let c = 0; c < 3; c++) {
                const depth = sigma[c]! * (columnR + sunlightR) + mieExtinction * (columnM + sunlightM);
                output[c]! += Math.exp(-depth) * (sigma[c]! * densityR * phaseR + mieScatter * densityM * phaseM) * step;
            }
        }
    }
    return output.map((v) => v * air.sunIntensity * 2 / ((1 + disc) * directions.length));
}

describe("production reference planetary atmosphere", () => {
    it("lights the planet once, sees geometry shadows, and invalidates accumulated lighting edits", async () => {
        const f = fixture(false);
        try {
            f.air.groundAlbedo = [0.1, 0.4, 0.7];
            const boundSun = new DirectionalLight(0xffffff, 1);
            f.air.sun = boundSun;
            f.scene.add(boundSun);
            const expected = f.air.groundAlbedo.map((v) => v * f.air.sunIntensity / Math.PI);
            await measure(f, "planet single source", 64, expected, 0.0005);
            const blocker = new Mesh(new PlaneGeometry(40, 40), new MeshBasicMaterial({ color: 0, side: DoubleSide }));
            blocker.rotation.x = -Math.PI / 2;
            blocker.position.y = 20;
            blocker.castShadow = true;
            f.scene.add(blocker);
            await measure(f, "planet solar shadow", 64, zero, 0.00001);
            f.scene.remove(blocker);
            // A shadow ray that does not intersect the scene still cannot see the sun through the planet.
            f.air.sunDirection.set(1, -0.15, 0).normalize();
            await measure(f, "geometric night", 64, zero, 0.00001);

            f.air.sunDirection.set(0, 1, 0);
            f.renderer.reference.spp = 8;
            f.renderer.reference.samplesPerFrame = 4;
            f.renderer.render(f.scene, f.camera);
            await nextFrame();
            f.renderer.render(f.scene, f.camera);
            expect(f.renderer.reference.samples).toBe(8);
            await nextFrame();
            f.air.groundAlbedo = [0.3, 0.3, 0.3];
            f.renderer.render(f.scene, f.camera);
            expect(f.renderer.reference.samples).toBe(4);
            await nextFrame();

            // Exercise the joint shader variant. A one-metre absorber is crossed by both camera and shadow rays.
            f.renderer.fog.enabled = true;
            f.renderer.fog.density = 0.3;
            f.renderer.fog.baseHeight = 1;
            f.renderer.fog.heightFalloff = 100;
            f.renderer.fog.albedo = [0, 0, 0];
            f.renderer.reference.fog = f.renderer.fog;
            await measure(f, "planet behind height fog", 64, [0.3, 0.3, 0.3].map((v) => v * 2 / Math.PI * Math.exp(-0.6 * 1.01)), 0.0006);
        } finally {
            f.renderer.dispose();
        }
    });

    it("conserves solar-disc flux through ozone and matches independent single scattering off the disc", async () => {
        const f = fixture(true);
        try {
            f.air.sunIntensity = 0.08;
            const solarRadiance = f.air.sunIntensity / (Math.PI * Math.sin(f.air.sunAngularDiameter / 2) ** 2);
            await measure(f, "vacuum solar disc", 64, [solarRadiance, solarRadiance, solarRadiance], 0.003);
            f.air.ozone = 1;
            const filtered = [0.000650, 0.001881, 0.000085].map((c) => solarRadiance * Math.exp(-15 * c));
            await measure(f, "solar disc after ozone", 512, filtered, 0.008);
            f.air.ozone = 0;
            f.air.rayleigh = 1;
            f.air.sunIntensity = 2;
            f.air.sunDirection.set(Math.sqrt(1 - 0.55 ** 2), 0.55, 0);
            const expected = singleScatter(f.air, f.camera.position.y / 1000);
            const one = await measure(f, "Rayleigh outside the solar disc", 512, expected, 0.0012);
            f.renderer.reference.maxBounces = 2;
            const multiple = await measure(f, "Rayleigh with additional scattering orders", 512);
            expect(multiple[2]! > one[2]! + 0.0008).toBe(true);
            f.air.sunDirection.set(0, -1, 0);
            await measure(f, "Rayleigh in the planet shadow", 128, zero, 0.00001);

            f.renderer.reference.maxBounces = 0;
            f.air.rayleigh = 0;
            f.air.turbidity = 4;
            f.air.sunDirection.set(Math.sqrt(1 - 0.91 ** 2), 0.91, 0);
            await measure(f, "forward Mie outside the solar disc", 512, singleScatter(f.air, f.camera.position.y / 1000), 0.0012);
        } finally {
            f.renderer.dispose();
        }
    });

    it("attenuates a finite camera-to-mesh path using only the ozone before the surface", async () => {
        const f = fixture(true);
        const geometry = new PlaneGeometry(100, 100);
        const material = new MeshBasicMaterial({ color: 0xffffff });
        try {
            const white = new Mesh(geometry, material);
            white.rotation.x = Math.PI / 2;
            white.position.y = 25000;
            f.camera.far = 64000;
            f.camera.updateProjectionMatrix();
            f.scene.add(white);
            f.air.sunIntensity = 0;
            await measure(f, "vacuum mesh radiance", 64, [1, 1, 1], 0.0002);
            f.air.ozone = 30; // amplify absorption to distinguish 7.5 km before the mesh from the full 15 km column
            await measure(f, "finite camera ozone", 512, [0.000650, 0.001881, 0.000085].map((c) => Math.exp(-30 * 7.5 * c)), 0.004);
        } finally {
            f.renderer.dispose();
            material.dispose();
            geometry.dispose();
        }
    });

    it("reports unsupported lunar transport instead of silently substituting the realtime environment", () => {
        const f = fixture(false);
        try {
            f.air.moonDirection = new Vector3(0, 1, 0);
            expect(() => f.renderer.render(f.scene, f.camera)).toThrow("moon emission/transport is not yet supported");
        } finally {
            f.renderer.dispose();
        }
    });

    it("transports the atmospheric solar disc through a closed absorbing water body and updates ozone attenuation", async () => {
        const f = fixture(false);
        const { renderer, scene, air, camera } = f;
        renderer.caustics.referencePhotons = 262144;
        renderer.caustics.referenceBurst = 1024;
        renderer.caustics.referenceCellSize = 0.04;
        renderer.caustics.referenceCapacity = 1 << 16;
        camera.position.y = 2;
        camera.lookAt(0, 1, 0);
        camera.fov = 25;
        camera.updateProjectionMatrix();
        air.sunAngularDiameter = 0.0093;
        air.sunIntensity = Math.PI;
        const receiver = new Mesh(new PlaneGeometry(2, 2), new OpenPBRMaterial({ baseColor: new Color(0xffffff), specularWeight: 0 }));
        receiver.rotation.x = -Math.PI / 2;
        receiver.position.y = 1;
        scene.add(receiver);
        const transmission = [0.7, 0.85, 0.95] as const;
        const water = new Mesh(new BoxGeometry(4, 0.4, 4), new MeshPhysicalMaterial({
            side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
            attenuationColor: new Color(...transmission), attenuationDistance: 1,
        }));
        water.position.y = 4;
        const fresnel = ((1.333 - 1) / (1.333 + 1)) ** 2;
        const expected = transmission.map((value) => {
            const absorb = value ** 0.4;
            return (1 - fresnel) ** 2 * absorb / (1 - (fresnel * absorb) ** 2);
        });
        try {
            const clear = await measure(f, "planet water caustic air control", 64, [1, 1, 1], 0.001);
            scene.add(water);
            const shaded = expected.map((value, i) => value * clear[i]!);
            await measure(f, "planet water caustic vacuum", 64, shaded, 0.006);
            air.ozone = 30;
            const filtered = shaded.map((value, i) => value * Math.exp(-30 * 15 * [0.000650, 0.001881, 0.000085][i]!));
            await measure(f, "planet water caustic after ozone", 128, filtered, 0.006);
            air.ozone = 0;
            const fill = new DirectionalLight(0xffffff, Math.PI / 2);
            fill.position.y = 1;
            fill.angularSize = 0.0002;
            scene.add(fill);
            await measure(f, "planet water caustic two suns", 64, shaded.map((value) => value * 1.5), 0.006);
            scene.remove(fill);
            air.sunDirection.set(0, -1, 0);
            await measure(f, "planet water caustic planet shadow", 64, zero, 0.001);
        } finally {
            renderer.dispose();
        }
    });
});
