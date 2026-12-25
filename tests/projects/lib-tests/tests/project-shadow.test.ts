import { BufferAttribute, BufferUsage, createBuffer, createComputePipeline, createGraphicsPipeline, createTexture,
    DirectionalShadowMaps, EditableMesh, encodePng, subdivideGeometry, fitShadowCascades, fs, GpuGeometryCache, PerspectiveCamera, PlaneGeometry, TextureUsage } from "nova";
import { describe, expect, it } from "nova/test";

const direction = { x: 0, y: 0, z: -1 };
const usage = TextureUsage.Sampled | TextureUsage.DepthStencil;

describe("project depth passes", () => {
    it("uses edited vertex streams and blends five maps on the GPU across camera motion", async () => {
        const camera = new PerspectiveCamera(45, 1, 1, 20);
        const geometry = new PlaneGeometry(4, 4).translate(0, 0, -1);
        const displacement = new BufferAttribute(new Float32Array(geometry.vertexCount), 1);
        geometry.setAttribute("projectShift", displacement);
        const cache = new GpuGeometryCache();
        const maps = new DirectionalShadowMaps();
        const caster = createGraphicsPipeline({ file: "project-depth.slang", vertexEntry: "vsMain", pixelEntry: "psMain",
            cull: "none", colorFormats: [], depthFormat: "depth32float", depthTest: true, depthWrite: true, depthCompare: "less" });
        const receiver = createComputePipeline({ file: "project-visibility.slang" });
        const output = createBuffer({ size: 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
        const values: number[] = [];
        let bounds = new Float32Array([0, 0, -1, 3]);
        const sample = async (depth: number, transition: number, drawAll: boolean) => {
            camera.position.z = depth - 5;
            camera.updateMatrixWorld();
            const fits = fitShadowCascades(camera, direction, [5, 7, 9, 11, 13], 128, bounds, transition);
            const passes = maps.update(fits, { softness: 1 });
            const { vertices, indices, indexCount } = cache.getGeometry(geometry);
            const shift = cache.getAttributeBuffer(geometry, "projectShift");
            for (const [i, pass] of passes.entries()) {
                // Intentionally provide opposing visibility in the first two maps to isolate the worst possible seam.
                if (!drawAll && i > 0 && i < 4) { pass.depth.clear(); continue; }
                caster.draw({ clipFromWorld: pass.clipFromWorld, vertices, indices, displacement: shift },
                    { targets: [], depth: pass.depth, clearDepth: 1, vertexCount: indexCount });
            }
            receiver.dispatchThreads({ shadow: maps.dataBuffer, output: output.uav, depth }, [1]);
            return Array.from(new Float32Array(await output.read()));
        };
        try {
            for (let i = 0; i <= 32; ++i) {
                const t = i / 32, result = await sample(4 + t, 0.25, false);
                values.push(result[0]!);
                expect(result[0]).toBeCloseTo(t * t * (3 - 2 * t), 5);
                expect(result[1]).toBeCloseTo(result[0]!, 5);
                expect(result.slice(2)).toEqual([0, 1]);
            }
            const jumps = values.slice(1).map((v, i) => Math.abs(v - values[i]!));
            const hard = [await sample(5, 0, false), await sample(5.03125, 0, false)];
            expect(hard.map(row => row[0])).toEqual([0, 1]);
            expect(Math.max(...jumps)).toBeLessThan(0.047);
            expect(await sample(4.5, 0.25, true)).toEqual([0, 0, 0, 1]);
            displacement.array.fill(30); displacement.needsUpdate = true;
            expect(await sample(4.5, 0.25, true)).toEqual([1, 1, 1, 1]);
            // A thin near blocker must not disappear when an off-ray bound extends the light volume to 9 km.
            displacement.array.fill(0); displacement.needsUpdate = true;
            geometry.scale(0.03, 0.03, 1);
            const local = await sample(4, 0, true);
            bounds = new Float32Array([0, 0, -1, 3, 2, 0, 9000, 0.1]);
            const extended = await sample(4, 0, true);
            fs.writeFile(".nova/thin-blocker.json", JSON.stringify({ local, extended }));
            expect(local[0]!).toBeLessThan(0.9);
            expect(extended[0]).toBeCloseTo(local[0]!, 5);
            const first = maps.dataBuffer.sampledTextures[0]!;
            expect(() => caster.draw({ vertices: maps.dataBuffer, indices: output, displacement: output },
                { targets: [], depth: first, vertexCount: 3 })).toThrow("depth target");
            fs.writeFile(".nova/project-depth.json", JSON.stringify({ values, peakStep: Math.max(...jumps), hard }));
        } finally { maps.dispose(); cache.dispose(); output.dispose(); caster.dispose(); receiver.dispose(); }
    });

    it("projects a moving cascade over a perforated solid against an analytic world grid", async () => {
        const camera = new PerspectiveCamera(55, 1, 1, 20);
        const blank = EditableMesh.extrude([[-1,-1],[1,-1],[1,1],[-1,1]], 1);
        const tool = EditableMesh.extrude([[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]], 2);
        const geometry = subdivideGeometry(blank.boolean(tool, "subtract").toGeometry(), { levels: 2 });
        const shift = new Float32Array(geometry.vertexCount).fill(0.25);
        geometry.setAttribute("shift", new BufferAttribute(shift, 1));
        const maps = new DirectionalShadowMaps(), cache = new GpuGeometryCache();
        const caster = createGraphicsPipeline({ file: "project-depth.slang", vertexEntry: "vsMain", pixelEntry: "psMain",
            cull: "none", colorFormats: [], depthFormat: "depth32float", depthTest: true, depthWrite: true, depthCompare: "less" });
        const receiver = createComputePipeline({ file: "project-visibility.slang", entry: "grid" });
        const count = 128 * 128;
        const output = createBuffer({ size: count * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
        const data = new Uint8Array(count * 4 * 6);
        const frames: number[][] = [];
        try {
            const { vertices, indices, indexCount } = cache.getGeometry(geometry);
            const displacement = cache.getAttributeBuffer(geometry, "shift");
            for (let frame = 0; frame <= 16; frame++) {
                const depth = 4 + frame / 16;
                camera.position.set(frame / 64, 0, depth - 5);
                camera.updateMatrixWorld();
                const fits = fitShadowCascades(camera, direction, [5, 8], 512, new Float32Array([0.25, 0, 0, 2]), 0.25);
                for (const { depth: target, clipFromWorld } of maps.update(fits, { softness: 1 })) {
                    caster.draw({ clipFromWorld, vertices, indices, displacement },
                        { targets: [], depth: target, clearDepth: 1, vertexCount: indexCount });
                }
                receiver.dispatchThreads({ shadow: maps.dataBuffer, output: output.uav, depth }, [128, 128]);
                const pixels = new Float32Array(await output.read());
                const errors = [0, 0];
                for (let i = 0; i < count; i++) {
                    const x = i % 128, y = i >>> 7;
                    const r = Math.max(Math.abs(x + 0.5 - 72), Math.abs(y + 0.5 - 64));
                    const expected = r > 16 && r < 32 ? 0 : 1;
                    for (let c = 0; c < 2; c++) {
                        const v = pixels[i * 4 + c]!;
                        if (!(v >= 0 && v <= 1)) throw new Error(`invalid visibility at ${i}`);
                        if (Math.min(Math.abs(r - 16), Math.abs(r - 32)) > 3 && v !== expected)
                            throw new Error(`incorrect visibility ${v} in channel ${c} away from edge at ${x},${y} frame ${frame}`);
                        errors[c] = errors[c]! + Math.abs(v - expected) / count;
                        if (frame % 8 === 0) {
                            const dst = ((y + 128 * c) * 384 + x + frame * 16) * 4;
                            data.fill(Math.round(v * 255), dst, dst + 3); data[dst + 3] = 255;
                        }
                    }
                }
                frames.push(errors);
            }
            fs.writeFile(".nova/grid.png", encodePng({ width: 384, height: 256, data, rowPitch: 384 * 4 }));
            fs.writeFile(".nova/grid.json", JSON.stringify({ meanAbsoluteError: frames }));
            expect(Math.max(...frames.flat())).toBeLessThan(0.02);
        } finally { maps.dispose(); cache.dispose(); output.dispose(); caster.dispose(); receiver.dispose(); }
    });

    it("resolves both axes of a straight shadow edge against the projected light disk", async () => {
        const camera = new PerspectiveCamera(45, 1, 1, 20);
        const geometry = new PlaneGeometry(3, 3).translate(-1.5, -1.5, -1);
        geometry.setAttribute("shift", new BufferAttribute(new Float32Array(geometry.vertexCount), 1));
        const maps = new DirectionalShadowMaps(), cache = new GpuGeometryCache();
        const caster = createGraphicsPipeline({ file: "project-depth.slang", vertexEntry: "vsMain", pixelEntry: "psMain",
            cull: "none", colorFormats: [], depthFormat: "depth32float", depthTest: true, depthWrite: true, depthCompare: "less" });
        const receiver = createComputePipeline({ file: "project-visibility.slang", entry: "edges" });
        const radii = [1.5, 1.8, 2, 4, 8];
        const output = createBuffer({ size: 256 * 32 * radii.length * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
        try {
            const { vertices, indices, indexCount } = cache.getGeometry(geometry);
            const displacement = cache.getAttributeBuffer(geometry, "shift");
            const pass = maps.update(fitShadowCascades(camera, direction, [6], 256), { softness: 1 })[0]!;
            caster.draw({ clipFromWorld: pass.clipFromWorld, vertices, indices, displacement },
                { targets: [], depth: pass.depth, clearDepth: 1, vertexCount: indexCount });
            receiver.dispatchThreads({ shadow: maps.dataBuffer, output: output.uav, depth: 5 }, [256, 32, radii.length]);
            const data = new Float32Array(await output.read());
            const rows = radii.map((radius, layer) => {
                let peak = 0, rms = 0, jitter = 0, lite = 0, count = 0;
                for (let x = 0; x < 256; x++) {
                    const offset = (x - 127.5) / 16;
                    // Visible area of a unit circle clipped by a half-plane.
                    const t = Math.min(1, Math.max(-1, offset / radius));
                    const expected = 0.5 + (Math.asin(t) + t * Math.sqrt(1 - t*t)) / Math.PI;
                    if (Math.abs(offset) > radius + 1) continue;
                    for (let phase = 0; phase < 32; ++phase) for (let axis = 0; axis < 2; ++axis) {
                        const base = (layer * 32 * 256 + x) * 4 + axis, i = base + phase * 256 * 4;
                        const v = data[i]!, delta = Math.abs(v - expected);
                        peak = Math.max(peak, delta); rms += delta * delta; count++;
                        jitter = Math.max(jitter, Math.abs(v - data[base]!));
                        lite = Math.max(lite, Math.abs(data[i+2]! - data[base+2]!));
                    }
                }
                return { radius, peak, rms: Math.sqrt(rms/count), jitter, lite };
            });
            fs.writeFile(".nova/edge-disk.json", JSON.stringify(rows));
            for (const row of rows) {
                expect(row.peak).toBeLessThan(0.11);
                expect(row.rms).toBeLessThan(row.radius === 1.5 ? 0.005 : row.radius >= 4 ? 0.006 : 0.02);
                expect(row.lite).toBeLessThan(0.00001);
                expect(row.jitter).toBeLessThan(0.00001);
            }
        } finally { maps.dispose(); cache.dispose(); output.dispose(); caster.dispose(); receiver.dispose(); }
    });

    it("separates inclined receivers from real blockers and follows oblique disk edges", async () => {
        const camera = new PerspectiveCamera(45, 1, 1, 20);
        const maps = new DirectionalShadowMaps(), cache = new GpuGeometryCache();
        const caster = createGraphicsPipeline({ file: "project-depth.slang", vertexEntry: "vsMain", pixelEntry: "psMain",
            cull: "none", colorFormats: [], depthFormat: "depth32float", depthTest: true, depthWrite: true, depthCompare: "less" });
        const inclined = createComputePipeline({ file: "project-visibility.slang", entry: "inclined" });
        const oblique = createComputePipeline({ file: "project-visibility.slang", entry: "oblique" });
        const output = createBuffer({ size: 4096 * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
        const fits = fitShadowCascades(camera, direction, [6], 256);
        const sample = async (geometry: PlaneGeometry, angle: number, slope: boolean) => {
            geometry.setAttribute("shift", new BufferAttribute(new Float32Array(geometry.vertexCount), 1));
            const { vertices, indices, indexCount } = cache.getGeometry(geometry);
            const displacement = cache.getAttributeBuffer(geometry, "shift");
            const pass = maps.update(fits, { softness: 1, bias: slope ? 0.05 : 0 })[0]!;
            caster.draw({ clipFromWorld: pass.clipFromWorld, vertices, indices, displacement },
                { targets: [], depth: pass.depth, clearDepth: 1, vertexCount: indexCount });
            (slope ? inclined : oblique).dispatchThreads({ shadow: maps.dataBuffer, output: output.uav, depth: angle }, slope ? [64, 64] : [128, 32]);
            return new Float32Array(await output.read());
        };
        try {
            const rows = [];
            for (let step = 0; step < 16; step++) {
                const angle = step * Math.PI / 16;
                const surface = (z: number) => new PlaneGeometry(4, 4).rotateY(Math.atan(3)).rotateZ(angle).translate(0, 0, z);
                const lit = await sample(surface(-5), angle, true);
                const blocked = await sample(surface(-4.93), angle, true);
                const pixels = await sample(new PlaneGeometry(3, 4).translate(-1.5, 0, -1).rotateZ(angle), angle, false);
                let error = 0, peak = 0, jitter = 0, dark = 0, leak = 0, residual = 0;
                for (let i = 0; i < pixels.length; ++i) {
                    const t = Math.max(-1, Math.min(1, ((i >> 2) % 128 - 63.5) / 48));
                    const expected = 0.5 + (Math.asin(t) + t * Math.sqrt(1 - t*t)) / Math.PI;
                    const delta = pixels[i]! - expected;
                    error += delta * delta;
                    peak = Math.max(peak, Math.abs(delta));
                    jitter = Math.max(jitter, Math.abs(pixels[i]! - pixels[i & ~3]!));
                    if ((i >> 2) % 128) residual += (pixels[i]! - pixels[i-4]!) ** 2;
                    dark += 1 - lit[i]!; leak += blocked[i]!;
                }
                const count = pixels.length;
                rows.push({ step, dark: dark/count, leak: leak/count, rms: Math.sqrt(error/count), peak, jitter, motion: Math.sqrt(residual/count) });
            }
            fs.writeFile(".nova/inclined.json", JSON.stringify(rows));
            for (const row of rows) {
                expect(row.dark).toBeLessThan(0.0001);
                expect(row.leak).toBeLessThan(0.0001);
                expect(row.rms).toBeLessThan(0.03);
                expect(row.peak).toBeLessThan(0.1);
                expect(row.jitter).toBeLessThan(0.00001);
                expect(row.motion).toBeLessThan(0.014);
            }
        } finally { maps.dispose(); cache.dispose(); output.dispose(); caster.dispose(); inclined.dispose(); oblique.dispose(); }
    });

    it("borrows only live distinct sampled depth targets and retires just its own resources", () => {
        const camera = new PerspectiveCamera();
        const fit = fitShadowCascades(camera, direction, [1, 4], 32);
        const table = new DirectionalShadowMaps();
        const a = createTexture({ width: 32, height: 32, format: "depth32float", usage });
        const b = createTexture({ width: 32, height: 32, format: "depth32float", usage });
        const invalid = createTexture({ width: 32, height: 32, format: "depth32float", usage: TextureUsage.DepthStencil });
        try {
            expect(table.receiverSettings).toBeNull();
            const owned = table.update(fit, { bias: 0.13 })[0]!.depth;
            const settings = table.receiverSettings;
            expect(settings?.bias).toBe(Math.fround(0.13));
            expect(table.ownedDepthBytes).toBe(32 * 32 * 4 * 2);
            table.update([]);
            expect(table.dataBuffer.sampledTextures.length).toBe(0);
            expect(table.ownedDepthBytes).toBe(32 * 32 * 4 * 2);
            expect(table.receiverSettings).toBeNull();
            expect(settings?.bias).toBe(Math.fround(0.13));
            expect(table.update(fit)[0]!.depth.id).toBe(owned.id);
            expect(() => table.update(fit, { maps: [a, a] })).toThrow("distinct");
            expect(() => table.update(fit, { maps: [a, invalid] })).toThrow("Sampled");
            expect(owned.disposed).toBe(false);
            expect(table.update(fit, { maps: [a, b] })[0]!.depth.id).toBe(a.id);
            expect(owned.disposed).toBe(true);
            expect(table.ownedDepthBytes).toBe(0);
            const created = table.update(fit);
            table.update([]);
            table.update([]);
            expect(created.every(pass => pass.depth.disposed)).toBe(true);
            expect(table.ownedDepthBytes).toBe(0);
            table.update([]);
            expect(table.dataBuffer.sampledTextures.length).toBe(0);
            table.dispose();
            expect(a.disposed || b.disposed).toBe(false);
            expect(() => table.update(fit)).toThrow("disposed");
            expect(() => fitShadowCascades(camera, direction, [2], 64, undefined, 1.1)).toThrow("transition");
            expect(() => fitShadowCascades(camera, direction, [1, 1 + 1e-9], 64)).toThrow("precision");
        } finally { table.dispose(); a.dispose(); b.dispose(); invalid.dispose(); }
    });
});
