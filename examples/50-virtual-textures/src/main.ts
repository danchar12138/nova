// Example 50: virtual textures and baked displacement. Four PBR materials of 4096 x 4096 texels (stone, moss, brick, sand: colour, normal and ORM maps, twelve
// virtual textures) live in one fixed pool of video memory: the renderer asks for the 128 x 128 pages the screen needs and the rest stays on disk (DirectStorage).
// The stone wall and the boulder are flat shapes displaced at bake time (`VirtualGeometry.bakeDisplaced`: adaptive subdivision, displacement along the normal,
// smooth normals) into virtual geometry. The scene is still, so the golden image is the converged state: the capture waits until every page has arrived.
import { BoxGeometry, Mesh, DirectionalLight, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, VirtualGeometry, VirtualMesh, VirtualTextureSet, createSkyTexture, fbm3 } from "nova";
import type { VirtualTexture } from "nova";

const renderer = new Renderer();
renderer.virtualGeometry.settings.blocking = true;
renderer.virtualGeometry.settings.errorPixels = 0.25;   // the displaced surface is fine relief: keep clusters at a quarter of a pixel of error
renderer.virtualTextures.settings.poolMB = 128;   // the whole texture system of the scene: four 4096 x 4096 materials would be 256 MB resident (BC7/BC5)
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.8, 0.45, 0.4] });
scene.backgroundEnvironment = true;

const set = VirtualTextureSet.bake(".nova/vt/example50.nvt", [{ kind: "stone", seed: 3 }, { kind: "moss", seed: 4 }, { kind: "brick", seed: 5 }, { kind: "sand", seed: 6 }]);
console.log(`virtual textures: ${set.textures.length} textures, ${(set.fileBytes / 1e6).toFixed(0)} MB on disk`);
function material(i: number, repeat: number, roughness = 1): MeshStandardMaterial {
    const m = set.material(i);
    for (const t of [m.map, m.normalMap, m.ormMap] as VirtualTexture[]) t.repeat = [repeat, repeat];
    return new MeshStandardMaterial({ map: m.map, normalMap: m.normalMap, roughnessMap: m.ormMap, metalnessMap: m.ormMap, aoMap: m.ormMap, roughness, metalness: 1 });
}

// A 4 x 3 m wall and a unit sphere, displaced by fbm relief (the wall by up to 0.25 m, the boulder 0.2 m) and baked into one virtual geometry container.
const relief = (scale: number) => (u: number, v: number): number => 0.5 + 0.5 * fbm3(u * scale, v * scale * 0.75, 1.3, { seed: 7, octaves: 6 });
const geometry = VirtualGeometry.bakeDisplaced(".nova/vg/example50.nvg", [
    { geometry: new PlaneGeometry(4, 3, 4, 3), displacement: { height: relief(7), scale: 0.25, maxEdge: 0.02 } },
    { geometry: new SphereGeometry(0.8, 48, 32), displacement: { height: relief(12), scale: 0.2, maxEdge: 0.02 } },
]);
console.log(`displaced geometry: ${geometry.meshCount} meshes, ${(geometry.triangles / 1e6).toFixed(2)} M triangles, ${geometry.pageCount} pages`);

const wall = new VirtualMesh(geometry, 0, material(0, 1));
wall.position.set(0, 1.5, -1.2);
const boulder = new VirtualMesh(geometry, 1, material(3, 2));
boulder.position.set(1.4, 0.75, 0.6);
scene.add(wall, boulder);

const floor = new Mesh(new PlaneGeometry(12, 12), material(1, 3));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const pillar = new Mesh(new BoxGeometry(0.7, 2.4, 0.7), material(2, 1));
pillar.position.set(-2.7, 1.2, 0.2);
scene.add(pillar);

const sun = new DirectionalLight(0xfff0dd, 4);
sun.position.set(24, 13, 12);
sun.lookAt(0, 0, 0);
sun.castShadow = true;
scene.add(sun);

const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.05, 100);
camera.position.set(0.8, 1.5, 4.4);
camera.lookAt(0, 1.2, -0.6);
let frame = 0;
renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
    if (frame % 40 === 0) console.log(`frame ${frame}`, JSON.stringify(renderer.virtualTextures.stats));
    frame++;
});
