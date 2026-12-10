// White furnace (PLAN P4-3 / B8): a white sphere inside a uniform environment of radiance 1 must come out with radiance 1 whatever its
// roughness, because the BSDF neither creates nor loses energy (multiple scattering included). Dielectrics and metals are both
// checked. Reads the linear scene color (before tone mapping), so the error is the BSDF's alone.
import { ClothMaterial, Color, DataTexture, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, SphereGeometry } from "nova";
import { describe, expect, it, waitFrames } from "nova/test";

const TOLERANCE = 0.01;

function halfToFloat(h: number): number {
    const e = (h >> 10) & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1;
    if (e === 0) return s * m * 2 ** -24;
    if (e === 31) return m ? NaN : s * Infinity;
    return s * (1 + m / 1024) * 2 ** (e - 15);
}

describe("white furnace", () => {
    for (const metalness of [0, 1]) {
        for (const roughness of [0.05, 0.25, 0.5, 0.75, 1]) {
            it(`metalness ${metalness}, roughness ${roughness}: radiance 1 within ${TOLERANCE * 100}%`, async () => {
                const size = 16;
                const texels = new Float32Array(size * (size / 2) * 4).fill(1);
                const env = new DataTexture(texels, size, size / 2, "rgba32f");
                env.mapping = "equirectangular";
                env.needsUpdate = true;
                const scene = new Scene();
                scene.environment = env;
                scene.backgroundEnvironment = true;
                const sphere = new Mesh(new SphereGeometry(1, 64, 32), new MeshStandardMaterial({ color: new Color(1, 1, 1), metalness, roughness }));
                scene.add(sphere);
                const camera = new PerspectiveCamera(30, 1, 0.1, 50);
                camera.position.set(0, 0, 6);
                const renderer = new Renderer({ width: 128, height: 128 });
                renderer.surfaceDetail = false;
                renderer.antialiasing = "none";
                renderer.render(scene, camera);
                await waitFrames(3);
                renderer.render(scene, camera);
                const shot = await renderer.sceneColor.read();
                const view = new DataView(shot.data);
                let worst = 0, sum = 0, n = 0;
                // The sphere fills about 63% of the half-height; sample the inner disk (45%) to stay clear of its silhouette.
                for (let y = 0; y < shot.height; y++) {
                    for (let x = 0; x < shot.width; x++) {
                        const dx = (x + 0.5) / shot.width * 2 - 1, dy = (y + 0.5) / shot.height * 2 - 1;
                        if (Math.hypot(dx, dy) > 0.45) continue;
                        const o = y * shot.rowPitch + x * 8;
                        for (let c = 0; c < 3; c++) {
                            const v = halfToFloat(view.getUint16(o + c * 2, true));
                            worst = Math.max(worst, Math.abs(v - 1));
                            sum += v;
                            n++;
                        }
                    }
                }
                const mean = sum / n;
                renderer.dispose();
                expect(Math.abs(mean - 1)).toBeLessThan(TOLERANCE);
                expect(worst).toBeLessThan(TOLERANCE * 2);
            });
        }
    }

    it("does not add energy or a white tint to the default cloth fuzz", async () => {
        const scene = new Scene();
        const env = new DataTexture(new Float32Array(16 * 8 * 4).fill(1), 16, 8, "rgba32f");
        env.mapping = "equirectangular";
        env.needsUpdate = true;
        scene.environment = env;
        const material = new ClothMaterial({ baseColor: 0xffffff });
        scene.add(new Mesh(new SphereGeometry(1, 64, 32), material));
        const camera = new PerspectiveCamera(30, 1, 0.1, 50);
        camera.position.z = 6;
        const renderer = new Renderer({ width: 128, height: 128 });
        renderer.surfaceDetail = false;
        renderer.antialiasing = "none";
        try {
            renderer.render(scene, camera);
            await waitFrames(3);
            renderer.render(scene, camera);
            const shot = await renderer.sceneColor.read();
            const view = new DataView(shot.data);
            let max = 0;
            for (let y = 20; y < 108; y++) for (let x = 20; x < 108; x++) {
                if (Math.hypot(x + 0.5 - 64, y + 0.5 - 64) > 39) continue;
                for (let c = 0; c < 3; c++) max = Math.max(max, halfToFloat(view.getUint16(y * shot.rowPitch + x * 8 + c * 2, true)));
            }
            expect(max > 0.9 && max <= 1 + TOLERANCE).toBe(true);
            const cloth = new ClothMaterial({ baseColor: new Color(0.35, 0.08, 0.045) });
            expect(cloth.fuzzColor.b / cloth.fuzzColor.r).toBe(cloth.baseColor.b / cloth.baseColor.r);
        } finally {
            renderer.dispose();
        }
    });
});
