import { GPUForest } from "./gpuforest";
import { PerspectiveCamera, TextureUsage, createTexture, onDispose, onFrame, present, renderConfig, time } from "nova";

const small = renderConfig.view === "million";
const forest = new GPUForest({ size: 4000, tilesPerSide: 50, treesPerTile: small ? 400 : 4000,
    visibleCapacity: small ? 120000 : 1000000, nearDistance: 55, farDistance: 1280, seed: 15 });
const width = 2560, height = 1440;
const color = createTexture({ width, height, format: "rgba8unorm", usage: TextureUsage.RenderTarget | TextureUsage.Sampled });
const depth = createTexture({ width, height, format: "depth32float", usage: TextureUsage.DepthStencil });
const camera = new PerspectiveCamera(55, width / height, .2, 1600);
let frame = 0, pending = false;
onFrame(() => {
    const path = Math.sin(time.elapsed*.55);
    camera.position.set(220*path, 32, 300-22*time.elapsed);
    camera.lookAt(220*path + 145, 3, camera.position.z-320);
    forest.draw(camera, color, depth, time.elapsed);
    present(color);
    if (++frame % 24 === 0 && !pending) {
        pending = true;
        void forest.stats().then((stats) => Object.assign(globalThis, { __forestStats: stats })).finally(() => { pending = false; });
    }
});
onDispose(() => { forest.dispose(); color.dispose(); depth.dispose(); });
