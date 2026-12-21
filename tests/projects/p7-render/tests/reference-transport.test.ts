import { AmbientLight, Atmosphere, BoxGeometry, Color, DirectionalLight, DoubleSide, FogVolume, Group, LeafMaterial, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Renderer, Scene, Texture } from "nova";
import { describe, expect, it } from "nova/test";

const size = 16;
const reflectance = [0.12, 0.32, 0.16] as const;
const transmittance = [0.03, 0.24, 0.10] as const;
const zero = [0, 0, 0];

function fixture() {
    const scene = new Scene();
    scene.background = new Color(0x000000);
    const leaf = new LeafMaterial({ color: new Color(...reflectance), diffuseTransmittance: new Color(...transmittance) });
    scene.add(new Mesh(new PlaneGeometry(0.08, 0.04), leaf));
    const camera = new PerspectiveCamera(12, 1, 0.001, 100);
    camera.position.z = 0.15;
    camera.lookAt(0, 0, 0);
    const renderer = new Renderer({ width: size, height: size, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0;
    return { scene, leaf, camera, renderer };
}

function decodeHalf(bits: number): number {
    const exponent = (bits >> 10) & 31;
    const fraction = (bits & 1023) / 1024;
    const sign = bits & 32768 ? -1 : 1;
    if (exponent === 31) return Number.NaN;
    return exponent ? sign * (1 + fraction) * 2 ** (exponent - 15) : sign * fraction * 2 ** -14;
}

type Capture = { renderer: Renderer; scene: Scene; camera: PerspectiveCamera | OrthographicCamera };

async function measure(f: Capture, name: string, expected: readonly number[], tolerance: number): Promise<number> {
    f.renderer.render(f.scene, f.camera);
    expect(f.renderer.reference.samples).toBe(f.renderer.reference.spp);
    const shot = await f.renderer.sceneColor.read();
    expect(shot.format).toBe("RGBA16_FLOAT");
    const data = new DataView(shot.data);
    let worst = 0;
    const sum = [0, 0, 0];
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            for (let c = 0; c < 3; c++) {
                const value = decodeHalf(data.getUint16(y * shot.rowPitch + x * 8 + c * 2, true));
                if (!Number.isFinite(value)) throw new Error(JSON.stringify({ name, x, y, channel: c, value: "non-finite" }));
                sum[c] = sum[c]! + value;
                worst = Math.max(worst, Math.abs(value - expected[c]!));
            }
        }
    }
    console.log(JSON.stringify({ name, samples: f.renderer.reference.spp, offset: f.renderer.reference.sampleOffset, expected, mean: sum.map((value) => value / (size * size)), worst, tolerance }));
    if (worst > tolerance) throw new Error(JSON.stringify({ name, expected, mean: sum.map((value) => value / (size * size)), worst, tolerance }));
    return worst;
}

function sample(f: Capture, spp: number, offset = 0) {
    f.renderer.reference.spp = spp;
    f.renderer.reference.samplesPerFrame = spp;
    f.renderer.reference.sampleOffset = offset;
}

function integrateEnvironment(pixels: Float32Array, width: number, height: number, rotation: number, transport: (cosine: number) => number): number[] {
    const sampleChannel = (u: number, v: number, channel: number): number => {
        const px = u * width - 0.5, py = v * height - 0.5;
        const x0 = Math.floor(px), y0 = Math.floor(py), tx = px - x0, ty = py - y0;
        const at = (x: number, y: number) => pixels[(((y % height) + height) % height * width + ((x % width) + width) % width) * 4 + channel]!;
        const a = at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx;
        const b = at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx;
        return a * (1 - ty) + b * ty;
    };
    const thetaSteps = height * 16, phiSteps = width * 16;
    const dTheta = Math.PI / thetaSteps, dPhi = 2 * Math.PI / phiSteps;
    const energy = [0, 0, 0];
    for (let y = 0; y < thetaSteps; y++) {
        const theta = (y + 0.5) * dTheta, sinTheta = Math.sin(theta), cosTheta = Math.cos(theta);
        for (let x = 0; x < phiSteps; x++) {
            const phi = ((x + 0.5) / phiSteps - 0.5) * 2 * Math.PI;
            const cosine = -Math.cos(phi + rotation) * sinTheta;
            const weight = transport(cosine) * sinTheta * dTheta * dPhi;
            if (weight === 0) continue;
            const u = (x + 0.5) / phiSteps, v = (y + 0.5) / thetaSteps;
            for (let c = 0; c < 3; c++) energy[c] = energy[c]! + sampleChannel(u, v, c) * weight;
        }
    }
    return energy;
}

function blocker(depth: number) {
    const mesh = new Mesh(new PlaneGeometry(6, 6), new MeshBasicMaterial({ color: 0x000000 }));
    mesh.position.z = depth;
    mesh.castShadow = true;
    return mesh;
}

describe("reference orthographic projection", () => {
    it("projects off-center color cards at different depths to exact pixel rectangles", async () => {
        const scene = new Scene();
        scene.background = new Color(0x000000);
        const rig = new Group();
        rig.position.set(3, 2, -4);
        rig.rotation.set(0.2, 0.45, -0.3);
        const camera = new OrthographicCamera(1, 5, 3, -1, 0.5, 15);
        scene.add(rig);
        rig.add(camera);
        const cards = [
            { x: 1, y: 2, depth: 2, rgb: [1, 0, 0] as const },
            { x: 11, y: 10, depth: 10, rgb: [0, 1, 0] as const },
            { x: 6, y: 6, depth: 0.25, rgb: [0, 0, 1] as const }, // in front of the near plane
        ];
        for (const card of cards) {
            const mesh = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ color: new Color(...card.rgb) }));
            mesh.position.set(1 + (card.x + 2) / 4, 3 - (card.y + 2) / 4, -card.depth);
            rig.add(mesh);
        }
        const renderer = new Renderer({ width: size, height: size, present: false });
        try {
            renderer.mode = "reference";
            renderer.caustics.enabled = false;
            renderer.reference.maxBounces = 0;
            renderer.reference.spp = 64;
            renderer.reference.samplesPerFrame = 32;
            const render = async () => {
                renderer.render(scene, camera);
                expect(renderer.reference.samples).toBe(32);
                renderer.render(scene, camera);
                expect(renderer.reference.samples).toBe(64);
                const shot = await renderer.sceneColor.read();
                expect(shot.format).toBe("RGBA16_FLOAT");
                const data = new DataView(shot.data);
                return (x: number, y: number, channel: number) =>
                    decodeHalf(data.getUint16(y * shot.rowPitch + x * 8 + channel * 2, true));
            };
            const pinhole = await render();
            const m = camera.matrixWorld.elements;
            renderer.reference.cinemaLens = {
                right: [m[0]!, m[1]!, m[2]!, 0.5], up: [m[4]!, m[5]!, m[6]!, 2], travel: [0, 0, 0, 0],
            };
            const lens = await render();
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    const card = cards.find((c) => c.depth >= camera.near && x >= c.x && x < c.x + 4 && y >= c.y && y < c.y + 4);
                    for (let c = 0; c < 3; c++) {
                        const expected = card?.rgb[c] ?? 0;
                        expect(pinhole(x, y, c)).toBe(expected);
                    }
                    expect(lens(x, y, 0)).toBe(card?.rgb[0] ?? 0); // focused red card
                    expect(lens(x, y, 2)).toBe(0); // clipped blue card
                }
            }
            expect(lens(10, 11, 1) > 0).toBe(true); // defocused green card spills into the next column
        } finally {
            renderer.dispose();
        }
    });
});

describe("playable leaf transport", () => {
    for (const mode of ["raster", "hybrid", "pt"] as const) it(`${mode} transmits the sun and respects blockers`, async () => {
        const f = fixture(), r = f.renderer;
        try {
            r.mode = mode;
            r.gi.enabled = false; r.ao.enabled = false; r.antialiasing = "none";
            f.scene.children[0]!.receiveShadow = true;
            r.rayTracedShadows = true;
            const sun = new DirectionalLight(0xffffff, Math.PI);
            sun.position.set(0, 0, -1); sun.castShadow = true;
            f.scene.add(sun);
            const read = async () => {
                r.render(f.scene, f.camera);
                const shot = await r.sceneColor.read(), data = new DataView(shot.data);
                return [0, 1, 2].map(c => decodeHalf(data.getUint16(8 * shot.rowPitch + 64 + c * 2, true)));
            };
            const lit = await read();
            f.scene.add(blocker(-0.05));
            const blocked = await read();
            console.log(JSON.stringify({ mode, lit, blocked }));
            for (let i = 0; i < 3; ++i) {
                expect(Math.abs(lit[i]! - transmittance[i]!)).toBeLessThan(0.001);
                expect(Math.abs(blocked[i]!)).toBeLessThan(0.001);
            }
        } finally { r.dispose(); }
    });
});

describe("reference leaf transport", () => {
    it("matches an oblique sun on either face and respects a back-side occluder", async () => {
        const f = fixture();
        try {
            f.renderer.reference.maxBounces = 0;
            const sun = new DirectionalLight(0xffffff, Math.PI);
            sun.angularSize = 0.2;
            sun.position.set(0.6, 0, -0.8);
            f.scene.add(sun);
            sample(f, 512);
            // Integrate the projection of a uniformly sampled cone onto the plane normal.
            const projected = 0.8 * (1 + Math.cos(sun.angularSize / 2)) / 2;
            await measure(f, "backlit", transmittance.map((value) => value * projected), 0.003);
            const occluder = blocker(-0.05);
            f.scene.add(occluder);
            await measure(f, "backlit occluded", zero, 0.0001);
            f.scene.remove(occluder);
            f.camera.position.z = -0.15;
            f.camera.lookAt(0, 0, 0);
            await measure(f, "frontlit from reverse camera", reflectance.map((value) => value * projected), 0.003);
            f.camera.position.z = 0.15;
            f.camera.lookAt(0, 0, 0);
            f.leaf.diffuseTransmittance.setRGB(0, 0, 0);
            f.leaf.needsUpdate = true;
            await measure(f, "backlit without transmission", zero, 0.0001);
        } finally {
            f.renderer.dispose();
        }
    });

    it("converges a narrow HDR source behind a transmissive leaf", async () => {
        const f = fixture();
        const width = 128, height = 64;
        const pixels = new Float32Array(width * height * 4);
        for (let i = 3; i < pixels.length; i += 4) pixels[i] = 1;
        pixels.set([10000, 5000, 2500], (39 * width + width / 2) * 4);
        const environment = new Texture(pixels, width, height, "rgba32f");
        environment.mapping = "equirectangular";
        environment.generateMipmaps = false;
        f.scene.environment = environment;
        f.scene.environmentIntensity = 1;
        const incident = integrateEnvironment(pixels, width, height, 0, (cosine) => Math.max(0, -cosine) / Math.PI);
        const expected = incident.map((value, c) => value * transmittance[c]!);
        const tolerance = Math.max(...expected) * 0.04;
        try {
            f.renderer.reference.maxBounces = 0;
            sample(f, 16384, 327680);
            await measure(f, "backlit HDR leaf, terminal surface", expected, tolerance);
            f.renderer.reference.maxBounces = 1;
            await measure(f, "backlit HDR leaf, MIS", expected, tolerance);
            const occluder = blocker(-0.05);
            f.scene.add(occluder);
            await measure(f, "backlit HDR leaf, occluded", zero, 0.001);
            f.scene.remove(occluder);
            f.scene.environmentRotation = Math.PI;
            await measure(f, "frontlit HDR leaf, MIS", incident.map((value, c) => value * reflectance[c]!), tolerance);
        } finally {
            f.renderer.dispose();
        }
    });

    it("converges to the linear energy of a two-sided sheet in a unit-radiance sky", async () => {
        const f = fixture();
        try {
            f.renderer.reference.maxBounces = 1;
            f.scene.add(new AmbientLight(0xffffff, Math.PI));
            const expected = reflectance.map((value, c) => value + transmittance[c]!);
            sample(f, 32);
            const coarse = await measure(f, "unit sky, coarse", expected, 0.125);
            sample(f, 2048, 4096);
            const fine = await measure(f, "unit sky, fine", expected, 0.016);
            expect(fine < coarse).toBe(true);
            sample(f, 2048, 8192);
            await measure(f, "unit sky, independent sample range", expected, 0.016);
            f.scene.add(blocker(-0.05));
            await measure(f, "unit sky, back hemisphere occluded", reflectance, 0.030);
            f.renderer.reference.maxBounces = 0;
            await measure(f, "unit sky, zero bounces", zero, 0.0001);
        } finally {
            f.renderer.dispose();
        }
    });
});

describe("reference environment importance sampling", () => {
    it("keeps uniform ambient separate from the environment MIS white furnace", async () => {
        const f = fixture();
        try {
            f.scene.remove(...f.scene.children);
            const pixels = new Float32Array(32 * 16 * 4);
            for (let i = 0; i < pixels.length; i += 4) {
                pixels[i] = pixels[i + 1] = pixels[i + 2] = pixels[i + 3] = 1;
            }
            const environment = new Texture(pixels, 32, 16, "rgba32f");
            environment.mapping = "equirectangular";
            environment.generateMipmaps = false;
            f.scene.environment = environment;
            f.scene.environmentIntensity = 1;
            f.scene.add(new AmbientLight(0xffffff, Math.PI), new Mesh(new PlaneGeometry(0.08, 0.04), new MeshStandardMaterial({ color: 0xffffff, roughness: 1 })));
            f.renderer.reference.maxBounces = 1;
            sample(f, 2048, 16384);
            await measure(f, "uniform ambient and unit HDR white furnace", [2, 2, 2], 0.025);
            f.renderer.reference.maxBounces = 0;
            sample(f, 32768, 131072);
            await measure(f, "unit HDR white furnace at the bounce limit", [1, 1, 1], 0.025);
        } finally {
            f.renderer.dispose();
        }
    });

    it("converges a seam HDR source under rotation to an independent angular integral", async () => {
        const f = fixture();
        try {
            f.scene.remove(...f.scene.children);
            const width = 32, height = 16;
            const pixels = new Float32Array(width * height * 4);
            for (let i = 3; i < pixels.length; i += 4) pixels[i] = 1;
            for (let c = 0; c < 3; c++) pixels[(10 * width) * 4 + c] = 5000;
            const environment = new Texture(pixels, width, height, "rgba32f");
            environment.mapping = "equirectangular";
            environment.generateMipmaps = false;
            f.scene.environment = environment;
            const rotation = 0.37;
            f.scene.environmentRotation = rotation;
            f.scene.environmentIntensity = 1;
            f.scene.add(new Mesh(new PlaneGeometry(0.08, 0.04), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 })));
            f.renderer.reference.maxBounces = 1;
            const expected = integrateEnvironment(pixels, width, height, rotation, (cosine) => Math.max(0, cosine) / Math.PI);
            sample(f, 32, 24576);
            const coarse = await measure(f, "narrow HDR environment, coarse", expected, Number.POSITIVE_INFINITY);
            sample(f, 2048, 32768);
            const fine = await measure(f, "narrow HDR environment, converged", expected, Math.max(...expected) * 0.12);
            expect(fine < coarse).toBe(true);

            // A large absorbing slab crosses both the camera ray and the environment shadow ray.
            const density = 8, thickness = 0.06;
            f.renderer.surfaceDetail = false;
            f.renderer.fog.enabled = true;
            f.renderer.fog.density = 0;
            f.renderer.fog.add(new FogVolume({ position: [0, 0, 0.08], size: [20, 20, thickness], density, edge: 0, color: [0, 0, 0] }));
            f.renderer.reference.fog = f.renderer.fog;
            const cameraCosine = 1 / Math.hypot(1, Math.SQRT2 * Math.tan(Math.PI / 30));
            const attenuated = integrateEnvironment(pixels, width, height, rotation,
                (cosine) => cosine > 0 ? cosine * Math.exp(-density * thickness / cosine) / Math.PI : 0)
                .map((value) => value * Math.exp(-density * thickness / cameraCosine));
            const tolerance = Math.max(...attenuated) * 0.12;
            f.renderer.reference.maxBounces = 0;
            sample(f, 2048, 65536);
            await measure(f, "narrow HDR with absorption, terminal surface", attenuated, tolerance);
            f.renderer.reference.maxBounces = 1;
            await measure(f, "narrow HDR with absorption, MIS", attenuated, tolerance);
            f.renderer.reference.cinemaLens = { right: [1, 0, 0, 0], up: [0, 1, 0, 1], travel: [0, 0, 0, 0] };
            f.renderer.reference.cameraMedium = new MeshPhysicalMaterial({ attenuationColor: new Color(0xffffff), attenuationDistance: 1 });
            await measure(f, "narrow HDR with absorption, lens and neutral camera medium", attenuated, tolerance);
        } finally {
            f.renderer.dispose();
        }
    });
});


describe("reference finite sun penumbra", () => {
    it("captures the profile through a closed absorbing water body", async () => {
        const width = 64, height = 64;
        const renderer = new Renderer({ width, height, present: false });
        renderer.mode = "reference";
        renderer.surfaceDetail = false;
        renderer.reference.maxRadiance = 0;
        renderer.reference.maxBounces = 0;
        renderer.reference.spp = renderer.reference.samplesPerFrame = 8192;
        renderer.caustics.referencePhotons = 1048576;
        renderer.caustics.referenceBurst = 4096;
        renderer.caustics.referenceCapacity = 1 << 19;
        renderer.caustics.referenceCellSize = 0.003125;
        const scene = new Scene();
        scene.background = new Color(0x000000);
        const camera = new OrthographicCamera(-0.2, 0.2, 0.25, -0.25, 0.01, 10);
        camera.position.set(0.5, 0, 0);
        camera.lookAt(1.5, 0, 0);
        const water = new MeshPhysicalMaterial({ color: 0xffffff, side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
            attenuationColor: new Color(0.7, 0.85, 0.95), attenuationDistance: 1 });
        const body = new Mesh(new BoxGeometry(0.4, 1, 1.4), water);
        body.position.set(-0.2, -0.5, 0);
        const receiver = new Mesh(new PlaneGeometry(0.8, 0.6), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 }));
        receiver.position.x = 1.5;
        receiver.rotation.y = -Math.PI / 2;
        const sun = new DirectionalLight(0xffffff, Math.PI);
        sun.position.set(-1, 0, 0);
        sun.angularSize = 0.16;
        scene.add(receiver, sun);

        const capture = async () => {
            renderer.render(scene, camera);
            const image = await renderer.sceneColor.read();
            expect(image.format).toBe("RGBA16_FLOAT");
            const data = new DataView(image.data);
            return Array.from({ length: height }, (_, y) => {
                const sum = [0, 0, 0];
                for (let x = 0; x < width; x++) {
                    for (let c = 0; c < 3; c++) sum[c] = sum[c]! + decodeHalf(data.getUint16(y * image.rowPitch + x * 8 + c * 2, true));
                }
                return sum.map((value) => value / width);
            });
        };
        try {
            renderer.caustics.enabled = false;
            const air = await capture();
            scene.add(body);
            const direct = await capture();
            renderer.caustics.enabled = true;
            await capture();
            const illuminated = await capture();
            expect(direct[0]![2]).toBe(air[0]![2]);
            expect(direct[63]![2]).toBe(0);
            expect(illuminated[63]![2]).toBeGreaterThan(0.9);
            console.log(JSON.stringify({ name: "finite sun water caustic profile", air, direct, illuminated }));
        } finally {
            renderer.dispose();
        }
    });
});

describe("reference water transport", () => {
    for (const angle of [0, 45]) it(`routes sunlight through a closed absorbing water body at ${angle} degrees`, async () => {
        const renderer = new Renderer({ width: size, height: size, present: false });
        renderer.mode = "reference";
        renderer.reference.maxRadiance = 0;
        renderer.reference.maxBounces = 0;
        renderer.caustics.photons = 4096;
        renderer.caustics.referencePhotons = 262144;
        renderer.caustics.referenceBurst = 1024;
        renderer.caustics.referenceCapacity = 1 << 16;
        renderer.caustics.referenceCellSize = 0.04;
        const scene = new Scene();
        scene.background = new Color(0x000000);
        const camera = new PerspectiveCamera(8, 1, 0.001, 100);
        camera.position.set(1.5, 0, 5);
        camera.lookAt(1.5, 0, 0);
        const water = new MeshPhysicalMaterial({
            color: 0xffffff, side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
            attenuationColor: new Color(0.7, 0.85, 0.95), attenuationDistance: 1,
        });
        const body = new Mesh(new BoxGeometry(0.4, 4, 4), water);
        body.position.x = -0.2;
        const receiver = new Mesh(new PlaneGeometry(1.5, 1.5), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0 }));
        receiver.position.x = 1.5;
        receiver.rotation.y = -Math.PI / 4;
        const sun = new DirectionalLight(0xffffff, Math.PI);
        const incidence = angle * Math.PI / 180;
        const sinI = Math.sin(incidence), cosI = Math.cos(incidence);
        sun.position.set(-cosI, -sinI, 0);
        sun.angularSize = 0.0002;
        scene.add(body, receiver, sun);

        const readReceiver = async () => {
            renderer.render(scene, camera);
            const image = await renderer.sceneColor.read();
            const data = new DataView(image.data);
            return (top: number, bottom: number) => {
                const sum = [0, 0, 0];
                for (let y = top; y < bottom; y++) {
                    for (let x = 2; x < 14; x++) {
                        for (let c = 0; c < 3; c++) sum[c] = sum[c]! + decodeHalf(data.getUint16(y * image.rowPitch + x * 8 + c * 2, true));
                    }
                }
                return sum.map((value) => value / (12 * (bottom - top)));
            };
        };
        const readCenter = async () => (await readReceiver())(2, 14);
        try {
            renderer.caustics.enabled = false;
            const blocked = await readCenter();
            renderer.caustics.enabled = true;
            await readCenter();
            const transmitted = await readCenter();
            water.attenuationColor.setRGB(1, 1, 1);
            water.needsUpdate = true;
            await readCenter();
            const clearWater = await readCenter();
            renderer.caustics.enabled = false;
            scene.remove(body);
            const air = await readReceiver();
            const clear = air(2, 14);
            const ior = water.ior;
            const cosT = Math.sqrt(1 - (sinI / ior) ** 2);
            const s = (cosI - ior * cosT) / (cosI + ior * cosT);
            const p = (ior * cosI - cosT) / (ior * cosI + cosT);
            const reflectance = (s * s + p * p) / 2;
            const expectedTransmission = [0.7, 0.85, 0.95].map((channel) => {
                const absorption = channel ** (0.4 / cosT);
                return (1 - reflectance) ** 2 * absorption / (1 - (reflectance * absorption) ** 2);
            });
            const expectedUnabsorbed = (1 - reflectance) / (1 + reflectance);
            const measuredTransmission = transmitted.map((value, c) => value / clear[c]!);
            const measuredUnabsorbed = clearWater.map((value, c) => value / clear[c]!);
            const measuredAbsorption = transmitted.map((value, c) => value / clearWater[c]!);
            const expectedAbsorption = expectedTransmission.map((value) => value / expectedUnabsorbed);
            const transmissionError = Math.max(...measuredTransmission.map((value, c) => Math.abs(value - expectedTransmission[c]!)));
            const unabsorbedError = Math.max(...measuredUnabsorbed.map((value) => Math.abs(value - expectedUnabsorbed)));
            const absorptionError = Math.max(...measuredAbsorption.map((value, c) => Math.abs(value - expectedAbsorption[c]!)));
            console.log(JSON.stringify({ name: `water caustic receiver ${angle} degrees`, blocked, transmitted, clearWater, clear, measuredTransmission,
                expectedTransmission, measuredUnabsorbed, expectedUnabsorbed, measuredAbsorption, expectedAbsorption,
                transmissionError, unabsorbedError, absorptionError, threshold: 0.006 }));
            expect(Math.max(...blocked)).toBeLessThan(0.001);
            expect(Math.min(...clear)).toBeGreaterThan(0.05);
            expect(transmissionError).toBeLessThan(0.006);
            expect(unabsorbedError).toBeLessThan(0.006);
            expect(absorptionError).toBeLessThan(0.006);

            if (angle === 0) {
                // The top of the slab is at y=0, which projects between rows 7 and 8.
                // Test interior bands away from the penumbra and the caustic grid filter.
                body.position.y = -2;
                water.attenuationColor.setRGB(0.7, 0.85, 0.95);
                water.needsUpdate = true;
                scene.add(body);
                const shadow = await readReceiver();
                const lit = air(2, 6), covered = air(10, 14);
                const shadowOutside = shadow(2, 6).map((value, c) => value / lit[c]!);
                const shadowInside = shadow(10, 14);
                renderer.caustics.enabled = true;
                await readReceiver();
                const filled = await readReceiver();
                const transmittedInside = filled(10, 14).map((value, c) => value / covered[c]!);
                const transmittedOutside = filled(2, 6).map((value, c) => value / lit[c]!);
                console.log(JSON.stringify({ name: "water caustic boundary bands", shadowOutside, shadowInside, transmittedInside, transmittedOutside }));
                expect(Math.max(...shadowOutside.map((value) => Math.abs(value - 1)))).toBeLessThan(0.006);
                expect(Math.max(...shadowInside)).toBeLessThan(0.001);
                expect(Math.max(...transmittedInside.map((value, c) => Math.abs(value - expectedTransmission[c]!)))).toBeLessThan(0.006);
                expect(Math.max(...transmittedOutside.map((value) => Math.abs(value - 1)))).toBeLessThan(0.006);

                // The first absorber lies upstream of the emission plane. The second lies after the water.
                // Both miss the camera ray. Removing the second also checks that the photon history is discarded.
                body.position.y = 0;
                const beforeWater = new FogVolume({ position: [-6, 0, 0], size: [0.5, 4, 4], density: 0.4, edge: 0, color: [0, 0, 0] });
                const afterWater = new FogVolume({ position: [0.5, 0, 0], size: [0.4, 4, 4], density: 0.5, edge: 0, color: [0, 0, 0] });
                renderer.fog.enabled = true;
                renderer.fog.density = 0;
                renderer.fog.add(beforeWater);
                renderer.fog.add(afterWater);
                renderer.reference.fog = renderer.fog;
                const both = (await readCenter()).map((value, c) => value / clear[c]!);
                afterWater.enabled = false;
                const upstream = (await readCenter()).map((value, c) => value / clear[c]!);
                console.log(JSON.stringify({ name: "water caustic absorbing fog", both, upstream }));
                expect(Math.max(...both.map((value, c) => Math.abs(value - expectedTransmission[c]! * Math.exp(-0.4))))).toBeLessThan(0.006);
                expect(Math.max(...upstream.map((value, c) => Math.abs(value - expectedTransmission[c]! * Math.exp(-0.2))))).toBeLessThan(0.006);
            }
        } finally {
            renderer.dispose();
        }
    });

    it("matches Fresnel and Beer-Lambert through shallow and deep water", async () => {
        const renderer = new Renderer({ width: size, height: size, present: false });
        renderer.mode = "reference";
        renderer.caustics.enabled = false;
        renderer.reference.maxRadiance = 0;
        renderer.reference.maxBounces = 6;
        const camera = new PerspectiveCamera(2, 1, 0.001, 100);
        const scene = new Scene();
        scene.background = new Color(0x000000);
        const f = { camera, renderer, scene };
        const attenuation = [0.25, 0.65, 0.80] as const;
        const ior = 1.333;
        const fresnel = ((ior - 1) / (ior + 1)) ** 2;
        const water = new MeshPhysicalMaterial({
            color: 0x000000, side: DoubleSide, roughness: 0, transmission: 1, ior,
            attenuationColor: new Color(...attenuation), attenuationDistance: 1,
        });
        const target = new Mesh(new PlaneGeometry(6, 6), new MeshBasicMaterial({ color: 0xffffff }));
        scene.add(target);
        try {
            for (const depth of [0.15, 0.8]) {
                const slab = new Mesh(new BoxGeometry(6, 6, depth), water);
                slab.position.z = -depth / 2;
                target.position.z = -depth - 0.2;
                scene.add(slab);
                camera.position.z = 0.5;
                camera.lookAt(0, 0, -1);
                sample(f, 4096, 16384);
                const expected = attenuation.map((channel) => {
                    const singlePass = channel ** depth;
                    return (1 - fresnel) ** 2 * singlePass / (1 - (fresnel * singlePass) ** 2);
                });
                await measure(f, `water slab ${depth} m`, expected, 0.023);
                if (depth === 0.8) {
                    const submergedDepth = 0.3;
                    camera.position.z = -submergedDepth;
                    camera.lookAt(0, 0, -1);
                    renderer.reference.cameraMedium = water;
                    const submerged = attenuation.map((channel) => (1 - fresnel) * ior ** 2 *
                        channel ** (depth - submergedDepth) / (1 - (fresnel * channel ** depth) ** 2));
                    await measure(f, "water slab submerged camera", submerged, 0.028);
                    // Keep camera and geometry fixed to exercise accumulation invalidation on medium changes.
                    renderer.reference.cameraMedium = null;
                    const withoutMedium = submerged.map((value, channel) => value / attenuation[channel]! ** (depth - submergedDepth));
                    await measure(f, "water slab missing camera medium control", withoutMedium, 0.028);
                }
                scene.remove(slab);
            }
        } finally {
            renderer.dispose();
        }
    });
});


describe("reference fog transport", () => {
    it("keeps refracted sunlight at volume vertices when the surface map is active", async () => {
        const f = fixture();
        const { scene, renderer } = f;
        scene.remove(...scene.children);
        const camera = new OrthographicCamera(-0.02, 0.02, 0.02, -0.02, 0.01, 10);
        camera.position.set(0.8, 0, 2);
        const capture = { scene, renderer, camera };
        const body = new Mesh(new BoxGeometry(0.4, 4, 4), new MeshPhysicalMaterial({ color: 0xffffff,
            side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
            attenuationColor: new Color(0.7, 0.85, 0.95), attenuationDistance: 1 }));
        body.position.x = -0.2;
        const back = new Mesh(new PlaneGeometry(0.8, 1), new MeshBasicMaterial({ color: 0x000000 }));
        back.position.set(0.8, 0, -1.1);
        const sun = new DirectionalLight(0xffffff, Math.PI);
        sun.position.set(-1, 0, 0);
        sun.angularSize = 0.5;
        scene.add(back, sun);
        renderer.reference.maxBounces = 6;
        renderer.fog.enabled = true;
        renderer.fog.density = 0;
        renderer.fog.anisotropy = 0;
        renderer.fog.add(new FogVolume({ position: [0.8, 0, 0], size: [0.4, 0.4, 0.4], edge: 0, density: 0.5, color: [0.5, 0.5, 0.5] }));
        renderer.reference.fog = renderer.fog;
        renderer.caustics.referencePhotons = 16384;
        renderer.caustics.referenceBurst = 32;
        renderer.caustics.referenceCapacity = 16384;
        try {
            sample(capture, 32768, 393216);
            const observe = async (name: string) => {
                renderer.render(scene, camera);
                expect(renderer.reference.samples).toBe(32768);
                const shot = await renderer.sceneColor.read();
                expect(shot.format).toBe("RGBA16_FLOAT");
                const data = new DataView(shot.data);
                const mean = [0, 0, 0];
                for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
                    mean[c] = mean[c]! + decodeHalf(data.getUint16(y * shot.rowPitch + x * 8 + c * 2, true)) / (size * size);
                }
                console.log(JSON.stringify({ name, mean }));
                return mean;
            };
            const air = await observe("sunlit scattering box, no water");
            scene.add(body);
            const cameraOnly = await observe("scattering box behind water, camera only");
            renderer.caustics.enabled = true;
            const split = await observe("scattering box behind water, surface photons and camera");
            expect(renderer.caustics.stats.active).toBe(true);
            expect(Math.min(...split)).toBeGreaterThan(0.013);
            expect(Math.max(...split.map((value, c) => Math.abs(value - cameraOnly[c]!)))).toBeLessThan(0.003);
            expect(Math.min(...air)).toBeGreaterThan(0.02);
            expect(split[2]! > split[0]!).toBe(true);
            renderer.fog.sunScale = 0;
            const muted = await observe("scattering box behind water, sun muted");
            expect(Math.max(...muted)).toBeLessThan(0.001);

            renderer.fog.sunScale = 1;
            const opaqueBody = new Mesh(body.geometry, new MeshBasicMaterial({ color: 0x000000 }));
            opaqueBody.position.copy(body.position);
            scene.remove(body);
            scene.add(opaqueBody);
            const blocked = await observe("scattering box with opaque water surrogate");
            expect(Math.max(...blocked)).toBeLessThan(0.001);
            scene.remove(opaqueBody);
            scene.add(body);

            const receiver = new Mesh(new PlaneGeometry(0.9, 0.9), new MeshPhysicalMaterial({
                color: 0xffffff, roughness: 1, specularIntensity: 0,
            }));
            receiver.position.x = 1.5;
            receiver.rotation.y = -Math.PI / 2;
            scene.add(receiver);
            camera.position.set(0.3, 0, 0);
            camera.lookAt(1.5, 0, 0);
            renderer.surfaceDetail = false;
            renderer.caustics.referencePhotons = 262144;
            renderer.caustics.referenceBurst = 2048;
            renderer.caustics.referenceCapacity = 1 << 18;
            renderer.caustics.referenceCellSize = 0.025;
            const mixed = await observe("mixed camera and photon paths behind water and scattering fog");
            expect(Math.min(...mixed)).toBeGreaterThan(0.45);

            scene.remove(receiver);
            camera.position.set(0.8, 0, 2);
            camera.lookAt(0.8, 0, 0);
            sun.angularSize = 0.0093;
            // After the fog vertex, two smooth water interfaces fit in the free bounce budget.
            // A second fog vertex has no line of sight to the disc and cannot cross the slab at the limit.
            renderer.reference.maxBounces = 1;
            const phaseIntegral = 0.5 * -Math.expm1(-0.5 * 0.4) * Math.exp(-0.5 * 0.2) / 4;
            const fresnel = ((1 - 1.333) / (1 + 1.333)) ** 2;
            const narrow = [0.7, 0.85, 0.95].map((channel) => phaseIntegral * (1 - fresnel) ** 2 * channel ** 0.4);
            sample(capture, 131072, 524288);
            await measure(capture, "natural sun diameter through water to fog", narrow, 0.004);
            sample(capture, 131072, 655360);
            await measure(capture, "natural sun diameter through water to fog, independent range", narrow, 0.004);
        } finally {
            renderer.dispose();
        }
    });

    it("converges the planetary sun through water into scattering fog", async () => {
        const { scene, renderer } = fixture();
        scene.remove(...scene.children);
        const camera = new OrthographicCamera(-0.02, 0.02, 0.02, -0.02, 0.01, 10);
        camera.position.set(0, 10, 2);
        camera.lookAt(0, 10, 0);
        const capture = { scene, renderer, camera };
        const body = new Mesh(new BoxGeometry(4, 0.4, 4), new MeshPhysicalMaterial({ color: 0xffffff,
            side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
            attenuationColor: new Color(0.7, 0.85, 0.95), attenuationDistance: 1 }));
        body.position.y = 11;
        const back = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ color: 0x000000 }));
        back.position.set(0, 10, -1.1);
        scene.add(body, back);
        const air = new Atmosphere();
        air.rayleigh = air.turbidity = air.ozone = air.starBrightness = 0;
        air.nightSky = [0, 0, 0];
        air.groundAlbedo = [0, 0, 0];
        air.sunDirection.set(0, 1, 0);
        air.sunAngularDiameter = 0.0093;
        air.sunIntensity = Math.PI;
        renderer.atmosphere = air;
        renderer.reference.maxBounces = 1;
        renderer.fog.enabled = true;
        renderer.fog.density = 0;
        renderer.fog.anisotropy = 0;
        renderer.fog.add(new FogVolume({ position: [0, 10, 0], size: [0.4, 0.4, 0.4], edge: 0,
            density: 0.5, color: [0.5, 0.5, 0.5] }));
        renderer.reference.fog = renderer.fog;
        // Independent normal-incidence single-scatter solution. The natural solar disc is narrow.
        const phaseIntegral = 0.5 * -Math.expm1(-0.5 * 0.4) * Math.exp(-0.5 * 0.2) / 4;
        const fresnel = ((1 - 1.333) / (1 + 1.333)) ** 2;
        const expected = [0.7, 0.85, 0.95].map((channel) => phaseIntegral * (1 - fresnel) ** 2 * channel ** 0.4);
        try {
            sample(capture, 131072, 786432);
            await measure(capture, "planet sun through water to fog", expected, 0.004);
            sample(capture, 131072, 917504);
            await measure(capture, "planet sun through water to fog, independent range", expected, 0.004);
            air.ozone = 30;
            const filtered = expected.map((value, c) => value * Math.exp(-30 * 15 * [0.000650, 0.001881, 0.000085][c]!));
            sample(capture, 131072, 1048576);
            await measure(capture, "planet sun through ozone and water to fog", filtered, 0.004);
            air.ozone = 0;
            const sun = new DirectionalLight(0xffffff, Math.PI / 2);
            sun.position.y = 1;
            sun.angularSize = 0.0093;
            scene.add(sun);
            sample(capture, 131072, 1179648);
            await measure(capture, "two solar sources through water to fog", expected.map((value) => value * 1.5), 0.004);
            // Separate the cones to exercise their selection probabilities and the summed PDF.
            const mu = Math.sqrt(3) / 2;
            sun.position.set(0.5, mu, 0);
            const muWater = Math.sqrt(1 - (1 - mu * mu) / 1.333 ** 2);
            const rs = ((mu - 1.333 * muWater) / (mu + 1.333 * muWater)) ** 2;
            const rp = ((1.333 * mu - muWater) / (1.333 * mu + muWater)) ** 2;
            const obliqueFresnel = (rs + rp) / 2;
            const oblique = [0.7, 0.85, 0.95].map((channel, c) => expected[c]! +
                0.5 * phaseIntegral * Math.exp(-0.1 * (1 / mu - 1)) * (1 - obliqueFresnel) ** 2 * channel ** (0.4 / muWater));
            sample(capture, 131072, 1441792);
            await measure(capture, "separate solar directions through water to fog", oblique, 0.004);
            renderer.fog.sunScale = 0;
            sample(capture, 8192, 1310720);
            await measure(capture, "two solar sources through water to fog, muted", zero, 0.001);
            renderer.fog.sunScale = 1;
            scene.remove(sun);
            air.sunDirection.set(0, -1, 0);
            sample(capture, 8192, 1318912);
            await measure(capture, "planet shadow on refracted fog", zero, 0.001);
        } finally {
            renderer.dispose();
        }
    });

    it("integrates extinction on camera and shadow paths and scatters forward in a bounded volume", async () => {
        const renderer = new Renderer({ width: size, height: size, present: false });
        renderer.mode = "reference";
        renderer.caustics.enabled = false;
        renderer.reference.maxRadiance = 0;
        renderer.reference.maxBounces = 0;
        const camera = new PerspectiveCamera(2, 1, 0.001, 100);
        camera.position.z = 0.5;
        camera.lookAt(0, 0, -1);
        const scene = new Scene();
        scene.background = new Color(0x000000);
        const f = { camera, renderer, scene };
        const fogDepth = 0.4;
        const extinction = 1.3;
        const volume = new FogVolume({ position: [0, 0, -0.8], size: [0.5, 0.5, fogDepth], edge: 0, density: extinction, color: [0, 0, 0] });
        renderer.fog.enabled = true;
        renderer.fog.density = 0;
        renderer.fog.anisotropy = 0.3;
        renderer.fog.add(volume);
        renderer.reference.fog = renderer.fog;
        const depth = extinction * fogDepth;
        const camTransmission = Math.exp(-depth);
        const target = new Mesh(new PlaneGeometry(0.5, 0.5), new MeshBasicMaterial({ color: 0xffffff }));
        target.position.z = -1.4;
        scene.add(target);
        const sun = new DirectionalLight(0xffffff, Math.PI);
        sun.angularSize = 0.0002;
        try {
            sample(f, 128, 32768);
            await measure(f, "fog camera extinction", [camTransmission, camTransmission, camTransmission], 0.001);
            const receiver = new Mesh(new PlaneGeometry(0.5, 0.5), new LeafMaterial({ color: 0xffffff }));
            receiver.position.z = target.position.z;
            scene.remove(target);
            scene.add(receiver);
            sun.position.z = 1;
            scene.add(sun);
            const roundTrip = camTransmission ** 2;
            await measure(f, "fog camera and shadow extinction", [roundTrip, roundTrip, roundTrip], 0.001);
            scene.remove(receiver);
            scene.remove(sun);
            const mirror = new Mesh(new PlaneGeometry(0.5, 0.5), new MeshStandardMaterial({ color: 0xffffff, roughness: 0, metalness: 1 }));
            mirror.position.z = target.position.z;
            const sky = new AmbientLight(0xffffff, Math.PI);
            scene.add(mirror, sky);
            renderer.reference.maxBounces = 1;
            await measure(f, "fog camera and mirror extinction", [roundTrip, roundTrip, roundTrip], 0.004);
            renderer.reference.maxBounces = 0;
            scene.remove(mirror, sky);
            scene.add(sun);
            // Keep a surface in the acceleration structure away from the view and light paths.
            target.position.x = 3;
            scene.add(target);
            sun.position.z = -1;
            sun.intensity = 4;
            volume.color = [0.6, 0.8, 1];
            sample(f, 4096, 65536);
            const g = renderer.fog.anisotropy;
            const phase = (1 + g) / (4 * Math.PI * (1 - g) ** 2);
            const singleScatter = volume.color.map((value) => sun.intensity * phase * value * depth * camTransmission);
            await measure(f, "fog forward scatter", singleScatter, 0.023);
            renderer.fog.anisotropy = 0;
            const isotropic = volume.color.map((value) => sun.intensity * value * depth * camTransmission / (4 * Math.PI));
            await measure(f, "fog isotropic scatter", isotropic, 0.012);

            const other = new FogVolume({ position: [...volume.position], size: [...volume.size], edge: 0, density: 0.7, color: [0, 0, 0] });
            renderer.fog.add(other);
            const overlapTransmission = Math.exp(-(extinction + other.density) * fogDepth);
            const absorbed = volume.color.map((value) => sun.intensity * value * depth * overlapTransmission / (4 * Math.PI));
            await measure(f, "fog scatter through overlapping absorber", absorbed, 0.012);
            other.color = [1, 0.3, 0.2];
            const mixed = volume.color.map((value, i) => sun.intensity * (depth * value + other.density * fogDepth * other.color[i]!) * overlapTransmission / (4 * Math.PI));
            await measure(f, "fog overlapping colored scattering", mixed, 0.012);
            other.enabled = false;
            volume.edge = 1;
            const softDepth = depth / 2;
            const softScatter = volume.color.map((value) => sun.intensity * value * softDepth * Math.exp(-softDepth) / (4 * Math.PI));
            await measure(f, "fog soft box scattering", softScatter, 0.012);
        } finally {
            renderer.dispose();
        }
    });

    it("adds overlapping box and ellipsoid extinction on camera and sun rays, and invalidates soft profile edits", async () => {
        const f = fixture();
        const { renderer, camera, scene } = f;
        scene.remove(...scene.children);
        camera.fov = 2;
        camera.updateProjectionMatrix();
        camera.position.z = 0.5;
        renderer.reference.maxBounces = 0;
        renderer.fog.enabled = true;
        renderer.fog.density = 0;
        renderer.reference.fog = renderer.fog;
        const box = new FogVolume({ position: [0, 0, -0.8], size: [0.8, 0.8, 0.4], edge: 0, density: 0.8, color: [0, 0, 0] });
        const ellipsoid = new FogVolume({ shape: "ellipsoid", position: [0, 0, -0.8], size: [8, 8, 0.4], edge: 0, density: 0.5, color: [0, 0, 0] });
        renderer.fog.add(box);
        renderer.fog.add(ellipsoid);
        const receiver = new Mesh(new PlaneGeometry(0.5, 0.5), new LeafMaterial({ color: 0xffffff }));
        receiver.position.z = -1.4;
        const sun = new DirectionalLight(0xffffff, Math.PI);
        sun.position.z = 1;
        sun.angularSize = 0.0002;
        scene.add(receiver, sun);
        try {
            sample(f, 4096, 12345);
            const hard = Math.exp(-2 * 0.4 * (box.density + ellipsoid.density));
            await measure(f, "fog overlapping shadow extinction", [hard, hard, hard], 0.001);
            // On the central chord the cubic soft shell has mean density 1/2, so edge=1 halves both path optical depths.
            ellipsoid.edge = 1;
            const soft = Math.exp(-2 * 0.4 * (box.density + ellipsoid.density / 2));
            await measure(f, "fog soft ellipsoid shadow extinction", [soft, soft, soft], 0.025);
            box.enabled = false;
            const onlyEllipsoid = Math.exp(-0.4 * ellipsoid.density);
            await measure(f, "fog disabled volume shadow control", [onlyEllipsoid, onlyEllipsoid, onlyEllipsoid], 0.025);
            ellipsoid.position[0] = 5;
            await measure(f, "fog off-ray ellipsoid control", [1, 1, 1], 0.001);
        } finally {
            renderer.dispose();
        }
    });

    it("converges the single scatter of a narrow HDR source in a homogeneous slab", async () => {
        const f = fixture();
        const { scene, renderer } = f;
        scene.remove(...scene.children);
        const offAxis = blocker(-1.4);
        offAxis.position.x = 10;
        scene.add(offAxis);
        const camera = new OrthographicCamera(-0.002, 0.002, 0.002, -0.002, 0.01, 10);
        camera.position.z = 0.5;
        const capture = { scene, renderer, camera };
        const width = 128, height = 64;
        const pixels = new Float32Array(width * height * 4);
        for (let i = 3; i < pixels.length; i += 4) pixels[i] = 1;
        pixels.set([10000, 5000, 2500], 39 * width * 4);
        const environment = new Texture(pixels, width, height, "rgba32f");
        environment.mapping = "equirectangular";
        environment.generateMipmaps = false;
        scene.environment = environment;
        scene.environmentIntensity = 1;
        const density = 0.6, thickness = 0.4, anisotropy = -0.4;
        const albedo: [number, number, number] = [0.7, 0.8, 0.9];
        renderer.fog.enabled = true;
        renderer.fog.density = 0;
        renderer.fog.anisotropy = anisotropy;
        renderer.fog.add(new FogVolume({ position: [0, 0, -0.8], size: [20, 20, thickness], edge: 0, density, color: albedo }));
        renderer.reference.fog = renderer.fog;
        renderer.reference.maxBounces = 0;
        // The bright texel and its bilinear support are all on the camera side of the slab.
        // Both prefixes run from its front face to the event: z for the camera and z/cosine for the sky ray.
        const expected = integrateEnvironment(pixels, width, height, 0, (cosine) => {
            if (cosine <= 0) return 0;
            const k = 1 + 1 / cosine;
            const phase = (1 - anisotropy ** 2) / (4 * Math.PI * (1 + anisotropy ** 2 + 2 * anisotropy * cosine) ** 1.5);
            return phase * -Math.expm1(-density * thickness * k) / k;
        }).map((value, c) => value * albedo[c]!);
        try {
            sample(capture, 32768, 196608);
            await measure(capture, "narrow HDR terminal fog scatter", expected, 0.06 * Math.max(...expected));
            renderer.fog.ambientScale = 0.25;
            await measure(capture, "narrow HDR terminal fog scatter scaled", expected.map((value) => value * 0.25), 0.015 * Math.max(...expected));
        } finally {
            renderer.dispose();
        }
    });

    it("counts escaped environment light once and blocks it inside a sealed room", async () => {
        const f = fixture();
        const { renderer, camera, scene } = f;
        scene.remove(...scene.children);
        scene.background = new Color(0xffffff);
        const ambient = new AmbientLight(0xffffff, Math.PI);
        scene.add(ambient);
        // Keep a traced surface away from the paths; later add a closed black room.
        const offAxis = blocker(-1.4);
        offAxis.position.x = 10;
        scene.add(offAxis);
        camera.position.z = 0.5;
        camera.fov = 2;
        camera.updateProjectionMatrix();
        renderer.fog.enabled = true;
        renderer.fog.density = 0;
        renderer.fog.anisotropy = 0;
        renderer.fog.add(new FogVolume({ position: [0, 0, -0.8], size: [0.5, 0.5, 0.4], edge: 0, density: 0.3, color: [1, 1, 1] }));
        renderer.reference.fog = renderer.fog;
        try {
            sample(f, 8192, 49152);
            renderer.reference.maxBounces = 0;
            // With only first scattering, higher orders are intentionally missing, bounded by 0.024 for this box.
            await measure(f, "fog unit sky terminal scatter", [1, 1, 1], 0.03);
            renderer.reference.maxBounces = 5;
            await measure(f, "fog unit sky multiple scattering", [1, 1, 1], 0.004);
            renderer.fog.ambientScale = 0;
            const direct = Math.exp(-0.3 * 0.4);
            await measure(f, "fog unit sky scale zero control", [direct, direct, direct], 0.015);
            renderer.fog.ambientScale = 1;
            const room = new Mesh(new BoxGeometry(4, 4, 4), new MeshBasicMaterial({ color: 0x000000, side: DoubleSide }));
            scene.add(room);
            await measure(f, "fog sealed room multiple scattering", zero, 0.001);
            renderer.reference.maxBounces = 0;
            await measure(f, "fog sealed room terminal scatter", zero, 0.001);

            scene.remove(ambient, room);
            const environment = new Texture(new Float32Array(32 * 16 * 4).fill(1), 32, 16, "rgba32f");
            environment.mapping = "equirectangular";
            environment.generateMipmaps = false;
            scene.environment = environment;
            scene.environmentIntensity = 1;
            sample(f, 16384, 262144);
            renderer.reference.maxBounces = 5;
            await measure(f, "fog unit HDR multiple scattering", [1, 1, 1], 0.004);
            scene.add(room);
            await measure(f, "fog sealed room HDR multiple scattering", zero, 0.001);
        } finally {
            renderer.dispose();
        }
    });

    it("integrates and samples the height profile on both sides of the base and up to the sky", async () => {
        const f = fixture();
        const { renderer, camera, scene } = f;
        scene.remove(...scene.children);
        camera.position.set(0, 3, 0);
        camera.up.set(0, 0, 1);
        camera.lookAt(0, 0, 0);
        camera.fov = 2;
        camera.updateProjectionMatrix();
        const fog = renderer.fog;
        fog.enabled = true;
        fog.density = 0.2;
        fog.heightFalloff = 0.5;
        fog.baseHeight = 0;
        fog.albedo = [0, 0, 0];
        fog.anisotropy = 0;
        fog.far = 2;       // a froxel bound must not truncate reference paths
        fog.coverSky = false;
        fog.lightExtinction = false;
        renderer.reference.fog = fog;
        renderer.reference.maxBounces = 0;
        const receiver = new Mesh(new PlaneGeometry(10, 10), new LeafMaterial({ color: 0xffffff }));
        receiver.rotation.x = -Math.PI / 2;
        receiver.position.y = -1;
        const sun = new DirectionalLight(0xffffff, Math.PI);
        sun.position.y = 1;
        sun.angularSize = 0.0002;
        scene.add(receiver, sun);
        try {
            const tauReceiver = fog.density * (1 + 1 / fog.heightFalloff);
            const tauCamera = fog.density / fog.heightFalloff * Math.exp(-3 * fog.heightFalloff);
            const tauSegment = tauReceiver - tauCamera;
            sample(f, 256, 72000);
            const light = Math.exp(-tauReceiver - tauSegment);
            await measure(f, "height fog crossing camera and sun", [light, light, light], 0.001);

            // Absorption over the same ray continues below base height and sums with a local region.
            const local = new FogVolume({ position: [0, -0.5, 0], size: [1, 0.4, 1], edge: 0, density: 0.25, color: [0, 0, 0] });
            fog.add(local);
            const overlap = light * Math.exp(-2 * local.density * local.size[1]);
            await measure(f, "height fog overlapping local absorption", [overlap, overlap, overlap], 0.001);
            local.enabled = false;

            const mirror = new Mesh(receiver.geometry, new MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0 }));
            mirror.rotation.x = receiver.rotation.x;
            mirror.position.y = receiver.position.y;
            const sky = new AmbientLight(0xffffff, Math.PI);
            scene.remove(receiver, sun);
            scene.add(mirror, sky);
            renderer.reference.maxBounces = 1;
            await measure(f, "height fog crossing camera and mirror", [light, light, light], 0.004);
            scene.remove(mirror, sky);
            scene.add(sun);
            renderer.reference.maxBounces = 0;

            const target = new Mesh(receiver.geometry, new MeshBasicMaterial({ color: 0x000000 }));
            target.rotation.x = receiver.rotation.x;
            target.position.y = receiver.position.y;
            scene.add(target);
            fog.albedo = [0.6, 0.8, 1];
            sun.intensity = 4;
            sample(f, 8192, 72000);
            const downward = sun.intensity * Math.exp(-tauCamera) * (1 - Math.exp(-2 * tauSegment)) / (8 * Math.PI);
            await measure(f, "height fog descending single scatter", fog.albedo.map((channel) => channel * downward), 0.009);

            camera.lookAt(0, 4, 0);
            const upward = sun.intensity * tauCamera * Math.exp(-tauCamera) / (4 * Math.PI);
            await measure(f, "height fog sky single scatter", fog.albedo.map((channel) => channel * upward), 0.006);

            camera.lookAt(0, 0, 0);
            scene.remove(target, sun);
            const white = new Mesh(receiver.geometry, new MeshBasicMaterial({ color: 0xffffff }));
            white.rotation.x = receiver.rotation.x;
            white.position.y = receiver.position.y;
            scene.add(white);
            fog.albedo = [0, 0, 0];
            fog.heightFalloff = 0;
            sample(f, 256, 72000);
            const constant = Math.exp(-fog.density * 4);
            await measure(f, "height fog zero falloff control", [constant, constant, constant], 0.001);
        } finally {
            renderer.dispose();
        }
    });
});
