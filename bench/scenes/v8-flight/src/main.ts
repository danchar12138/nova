import { AmbientLight, ConeGeometry, DirectionalLight, Matrix4, MeshStandardMaterial,
    PerspectiveCamera, Renderer, Scene, WorldPages, createSkyTexture, renderConfig } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.backgroundEnvironment = true;
scene.environment = createSkyTexture({ sunDirection: [-0.4, 0.7, 0.5] });
const camera = new PerspectiveCamera(52, renderer.width / renderer.height, 0.4, 1024);
const sun = new DirectionalLight(0xffead1, 2.7);
sun.position.set(-3, 8, 4);
scene.add(sun, new AmbientLight(0xc7dce7, 0.38));
const size = 384;
const heightAt = (x: number, z: number) => 27 * Math.sin(x / 272) * Math.cos(z / 271) + 12 * Math.sin((z + x) / 97) + 6 * Math.sin(x / 43) * Math.cos(z / 42);
const soil = new MeshStandardMaterial({ color: 0x697d59, roughness: 0.94 });
const trees = new MeshStandardMaterial({ color: 0x394f36, roughness: 0.9 });
const cone = new ConeGeometry(3.9, 27, 6);
const matrix = new Matrix4();
const world = new WorldPages({ cellSize: size, loadRadius: 2200, unloadRadius: 2550, budgetMs: 2, tileQuads: 16,
    heightAt, terrainMaterial: soil,
    *batches(cell) {
        const matrices = new Float32Array(48 * 16);
        let seed = (Math.imul(cell.x, 73856093) ^ Math.imul(cell.z, 19349663)) >>> 0;
        const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
        for (let i = 0; i < 48; i++) {
            const x = (random() - 0.5) * size, z = (random() - 0.5) * size;
            matrix.makeTranslation(x, heightAt(cell.centerX + x, cell.centerZ + z) + 10, z);
            matrices.set(matrix.elements, i * 16);
        }
        yield { geometry: cone, material: trees, matrices };
    },
});
scene.add(world);

// 18 km sampled over 241 frames. Very high fixed speed tests the page budget, not gameplay tuning.
const stride = 75, x0 = -9000;
const position = { x: x0, z: 0 };
const velocity = { x: 60 * stride, z: 0 };
const lookahead = renderConfig.view === "no-lookahead" ? 0 : 0.14;
for (let i = 0; i < 600; i++) {
    world.updateAhead(position, velocity, lookahead);
    if (!world.stats.loading && !world.stats.queued) break;
}
let frame = 0;
renderer.setAnimationLoop(() => {
    const i = frame++;
    position.x = x0 + stride * i;
    world.updateAhead(position, velocity, lookahead);
    // Conservative XZ disk guard. Check every page that can intersect the tested forward sight corridor.
    for (let x = Math.floor(position.x / size); x <= Math.floor((position.x + 1100) / size); x++) {
        for (let z = -3; z <= 2; z++) {
            if (!world.isLoaded(x, z)) throw new Error(`V8 missing page ${x},${z} in visible corridor at frame ${i}`);
        }
    }
    camera.position.set(position.x, heightAt(position.x, 0) + 105, 0);
    camera.lookAt(position.x + 280, 25, 0);
    renderer.render(scene, camera);
});
