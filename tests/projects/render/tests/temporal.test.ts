import { Color, createTexture, Mesh, MeshBasicMaterial, NovaError, PerspectiveCamera, PlaneGeometry,
    PostEffect, Renderer, Scene, TemporalResolve, TextureUsage, type GpuTexture, type PostContext } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("exact graphics > temporal resolve preserves linear HDR and caller ownership", async () => {
    const taa = new TemporalResolve();
    const texture = (format: string) => createTexture({ width: 8, height: 8, format, usage: TextureUsage.Sampled | TextureUsage.Storage });
    const current = texture("rgba16float"), output = texture("rgba16float"), history = texture("rgba16float");
    const depth = texture("r32float"), motion = texture("rg32float");
    const args = { current, output, motion, depth, jitter: [0, 0] as const };
    try {
        for (const invalid of [{ history: output }, { output: current }, { motion: depth }, { blend: NaN }, { jitter: [1, 0] as const }]) {
            let code = "";
            try { taa.dispatch({ ...args, ...invalid }); } catch (error) {
                if (!(error instanceof NovaError)) throw error;
                code = error.code;
            }
            expect(code).toBe("NV-RENDER-0001");
        }
        const hdr = new Uint16Array(8 * 8 * 4);
        // A 4096:1 signal must not be capped by a luminance compression inverse.
        for (let i = 0; i < 64; ++i) hdr.set([0x6c00, 0x6800, 0x3c00, 0x3c00], i * 4);
        current.write(hdr); history.write(hdr);
        motion.write(new Float32Array(128).fill(0.5 / 8)); depth.write(new Float32Array(64));
        for (const previous of [undefined, history]) {
            taa.dispatch({ ...args, history: previous });
            const image = await output.read(), view = new DataView(image.data);
            for (let c = 0; c < 3; c++) {
                const actual = view.getUint16(3 * image.rowPitch + 3 * 8 + c * 2, true);
                expect(Math.abs(actual - hdr[c]!)).toBeLessThan(2);
            }
        }
        taa.dispose();
        expect([current, output, depth, motion, history].every(t => !t.disposed)).toBe(true);
    } finally {
        taa.dispose();
        for (const t of [current, output, depth, motion, history]) t.dispose();
    }
});

it("exact graphics > temporal reconstruction matches independent dispatch across motion, cuts and spatial upsampling", async () => {
    const r = new Renderer({ width: 64, height: 40, present: false, upscaler: "taa" });
    const pass = new TemporalResolve();
    const targets = [0, 1].map(() => createTexture({ width: 64, height: 40, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled }));
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1.6, 0.01, 20);
    const strip = new Mesh(new PlaneGeometry(0.3, 1), new MeshBasicMaterial({ color: 0xffffff }));
    strip.position.z = -2;
    scene.add(strip); scene.background = new Color(0);
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    let frame = 0, useHistory = false;
    class Compare extends PostEffect {
        readonly name = "compare";
        apply(ctx: PostContext, current: GpuTexture): GpuTexture {
            const jitter = r.antialiasing === "taa" ? TemporalResolve.jitter(frame, 64 / ctx.width) : [0, 0] as const;
            pass.dispatch({ current, motion: ctx.motion, depth: ctx.depth, jitter, output: targets[frame % 2]!,
                history: useHistory ? targets[1 - frame % 2] : undefined });
            return current;
        }
    }
    r.effects.add(new Compare());
    try {
        const sequence = [false, true, true, false, true, false, false, false, true, true];
        for (; frame < sequence.length; ++frame) {
            if (frame === 3) { camera.position.x = 0.4; r.resetTemporal(); }
            if (frame === 5) r.renderScale = 0.5;
            if (frame === 9) strip.visible = false;
            strip.position.x = frame * 0.04;
            useHistory = sequence[frame]!;
            r.antialiasing = frame === 6 ? "none" : "taa";
            r.render(scene, camera);
            expect(r.graphicsSnapshot()?.taaHistoryBound).toBe(useHistory);
            const [a, b] = await Promise.all([r.sceneColor.read(), targets[frame % 2]!.read()]);
            const bytes = new Uint8Array(a.data), other = new Uint8Array(b.data);
            let energy = 0;
            for (let y = 0; y < 40; y++) for (let x = 0; x < 64 * 8; x++) {
                const v = bytes[y * a.rowPitch + x]!;
                if (v !== other[y * b.rowPitch + x]) throw new Error(`temporal mismatch frame ${frame}, row ${y}, byte ${x}`);
                if (x % 8 < 6) energy += v;
            }
            expect(energy > 0).toBe(frame !== 9);
        }
    } finally { pass.dispose(); r.dispose(); targets.forEach(t => t.dispose()); }
});

it("exact graphics > moving subpixel strips retain analytic coverage and limit frame residual", async () => {
    const r = new Renderer({ width: 96, height: 64, present: false, upscaler: "taa" });
    const scene = new Scene(), camera = new PerspectiveCamera(90, 1.5, 0.01, 100);
    r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    scene.background = new Color(0);
    // At z=-32 one world unit spans exactly one pixel. Integrate the visible intervals of each strip.
    const geometry = new PlaneGeometry(0.55, 20), material = new MeshBasicMaterial({ color: 0xffffff });
    const centers = Array.from({ length: 61 }, (_, i) => (i - 30) * 1.65);
    for (const x of centers) {
        const strip = new Mesh(geometry, material);
        strip.position.set(x, 0, -32); scene.add(strip);
    }
    try {
        let error = 0, residual = 0, count = 0;
        const previous = new Float64Array(96);
        for (let n = 0; n < 32; ++n) {
            camera.position.x = Math.max(0, n - 15) * 0.205;
            r.render(scene, camera);
            const rgb = await linearSceneRgb(r);
            if (n < 15) continue;
            for (let x = 8; x < 88; x++) {
                const left = x - 48 + camera.position.x;
                let coverage = 0;
                for (const c of centers) coverage += Math.max(0, Math.min(left + 1, c + 0.275) - Math.max(left, c - 0.275));
                const delta = rgb[3 * (32 * 96 + x)]! - coverage;
                if (n > 15) { error += Math.abs(delta); residual += Math.abs(delta - previous[x]!); count++; }
                previous[x] = delta;
            }
        }
        expect(error / count).toBeLessThan(0.18);
        expect(residual / count).toBeLessThan(0.15);
    } finally { r.dispose(); }
});
