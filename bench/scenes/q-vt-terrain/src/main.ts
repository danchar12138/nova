// Q-VT terrain (docs/roadmap-quality.md, Q9; ADR 0032): the terrain colour from the GPU virtual texture (default) or from the per chunk CPU textures (`chunks`).
// Views: `ground` (eye height 2 m), `hill` (40 m above the ground, the island in front), `fly` (a fast low flight; flag `vN` m/s, default 40, `log` prints
// `VTSTAT {...}` per frame). Flags: `chunks` the old per chunk CPU textures, `log`, `poolN` pool size in MB.
import { Atmosphere, DirectionalLight, PerspectiveCamera, Renderer, Scene, Terrain, TextureUsage, createTexture, renderConfig, terrainColor } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = ["ground", "hill", "fly", "check"].includes(viewName!) ? viewName! : "ground";
let chunks = false, log = false, speed = 40;
for (const f of flags) {
    if (f === "chunks") chunks = true;
    else if (f === "log") log = true;
    else if (/^v\d+$/.test(f)) speed = Number(f.slice(1));
    else if (/^pool\d+$/.test(f)) renderer.generatedVirtualTextures.settings.poolMB = Number(f.slice(4));
}

const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(16);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 600;
scene.add(sun);
atmosphere.sun = sun;
const terrain = new Terrain({ size: 4096, seed: 3, virtualTexture: !chunks });
scene.add(terrain);

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.3, 20000);
let frame = 0;
renderer.setAnimationLoop(() => {
    frame++;
    if (view === "fly") {
        const x = -300 + (frame / 60) * speed * 0.45, z = 600 - (frame / 60) * speed * 0.9;
        camera.position.set(x, terrain.heightAt(x, z) + 6, z);
        camera.lookAt(x + 200, terrain.heightAt(x, z) + 2, z - 400);
    } else if (view === "ground") {
        camera.position.set(-300, terrain.heightAt(-300, 600) + 2, 600);
        camera.lookAt(-100, terrain.heightAt(-300, 600) + 1, 300);
    } else {
        camera.position.set(-300, terrain.heightAt(-300, 600) + 40, 600);
        camera.lookAt(-100, terrain.heightAt(-300, 600) + 8, 0);
    }
    terrain.update(camera);
    renderer.render(scene, camera);
    if (log && !chunks) {
        const s = renderer.generatedVirtualTextures.stats;
        console.log(`VTSTAT ${JSON.stringify({ frame, coarse: +s.coarse.toFixed(4), none: +s.none.toFixed(4), requested: s.requested, missing: s.missing, resident: s.resident, loaded: s.loaded, evicted: s.evicted, memoryMB: +s.memoryMB.toFixed(1), chunks: terrain.stats.visible })}`);
    }
});

// `check`: the pages the GPU draws against the CPU rules (terrainColor), mean absolute difference in 8 bit levels per page.
if (view === "check") {
    const generator = terrain.virtualTexture!.generator as unknown as { generate(level: number, x: number, y: number, pool: unknown, tx: number, ty: number): void; texels: number };
    const tex = createTexture({ width: 144, height: 144, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.CopySrc | TextureUsage.Sampled, name: "check tile" });
    const half = 2048;
    const pages: [number, number, number][] = [[0, 70, 90], [0, 100, 60], [2, 30, 20], [4, 8, 7], [6, 1, 1]];
    let index = 0;
    const next = (): void => {
        const [level, px, py] = pages[index++]!;
        generator.generate(level, px, py, tex, 0, 0);
        void tex.read().then((r) => {
            const bytes = new Uint8Array(r.data);
            const texel = 4096 / (generator.texels >> level);
            let sum = 0, max = 0, n = 0;
            for (let j = 0; j < 144; j += 3) for (let i = 0; i < 144; i += 3) {
                const x = -half + (px * 128 - 8 + i + 0.5) * texel, z = -half + (py * 128 - 8 + j + 0.5) * texel;
                const h = terrain.height.heightAt(x, z);
                const c = terrainColor(terrain.height, x, z, h, terrain.height.normalAt(x, z, texel <= 1 ? Math.max(texel, 0.5) : 4)[1], 3);
                for (let k = 0; k < 3; k++) { const d = Math.abs(bytes[j * r.rowPitch + i * 4 + k]! - Math.round(Math.min(1, c[k]!) * 255)); sum += d; max = Math.max(max, d); n++; }
            }
            console.log(`CHECK level ${level} page ${px},${py}: mean abs diff ${(sum / n).toFixed(3)} levels, max ${max}`);
            if (index < pages.length) next();
        });
    };
    next();
}
