// Example 35: the OpenPBR material models on two rows of spheres, rendered with the path tracer:
//   row 1: coat (clear-coated paint), fuzz (velvet cloth), thin film (soap-bubble colors), anisotropic metal, a metal made from a MaterialX document;
//   row 2: skin (subsurface), glass (transmission with absorption), a layered/blended material (steel mixed with rust), relief (parallax occlusion
//          mapping + a detail normal map) and an eye.
// The MaterialX document is text in this file (`MaterialXLoader.parse`); `load("assets/x.mtlx")` reads one from disk the same way.
import {
    AmbientLight, BoxGeometry, DataTexture, DirectionalLight, EyeMaterial, Mesh, MaterialXLoader, MeshStandardMaterial, OpenPBRMaterial, PerspectiveCamera, PlaneGeometry,
    Renderer, Scene, SkinMaterial, SphereGeometry, ClothMaterial, Color, createIrisTexture, createPoreNormalMap, createEyeballGeometry, createSkyTexture, mixMaterials, onFrame,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(28, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.35, 9.2);
camera.lookAt(0, 0.85, 0);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-4, 8, 6);
sun.castShadow = true;
scene.add(sun, new AmbientLight(0xffffff, 0.2));
const floor = new Mesh(new BoxGeometry(14, 0.2, 6), new MeshStandardMaterial({ color: 0x70747a, roughness: 0.9 }));
floor.position.set(0, -0.1, 0);
floor.receiveShadow = true;
scene.add(floor);

const MTLX = `<?xml version="1.0"?>
<materialx version="1.38">
  <open_pbr_surface name="gold_shader" type="surfaceshader">
    <input name="base_color" type="color3" value="1.0, 0.78, 0.34" />
    <input name="base_metalness" type="float" value="1" />
    <input name="specular_roughness" type="float" value="0.28" />
  </open_pbr_surface>
  <surfacematerial name="gold" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="gold_shader" />
  </surfacematerial>
</materialx>`;
const mtlx = new MaterialXLoader().parse(MTLX, ".");

// a relief texture: bricks (height) and a tiled fine grain (detail normal)
const N = 128;
const bricks = new Uint8Array(N * N * 4);
for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
        const row = Math.floor(y / 16), xo = (x + (row % 2) * 16) % 32;
        const mortar = xo < 3 || y % 16 < 3;
        const h = mortar ? 40 : 200 + ((x * 7 + y * 13) % 30);
        const o = (y * N + x) * 4;
        bricks[o] = bricks[o + 1] = bricks[o + 2] = h; bricks[o + 3] = 255;
    }
}
const height = new DataTexture(bricks, N, N);

const steel = new OpenPBRMaterial({ baseColor: new Color(0xb8bcc2), baseMetalness: 1, specularRoughness: 0.3 });
const rust = new OpenPBRMaterial({ baseColor: new Color(0x7a3a1e), baseMetalness: 0.2, specularRoughness: 0.85 });
const iris = createIrisTexture(0x4a7a9a);

const row1: Array<OpenPBRMaterial | null> = [
    new OpenPBRMaterial({ baseColor: new Color(0xb02020), specularRoughness: 0.5, coatWeight: 1, coatRoughness: 0.1, coatIor: 1.6 }),
    new ClothMaterial({ baseColor: new Color(0x40206a), fuzzColor: new Color(0xe0c0ff) }),
    new OpenPBRMaterial({ baseColor: new Color(0x202020), specularRoughness: 0.2, thinFilmWeight: 1, thinFilmThickness: 520, thinFilmIor: 1.45 }),
    new OpenPBRMaterial({ baseColor: new Color(0xd8d8d8), baseMetalness: 1, specularRoughness: 0.45, specularRoughnessAnisotropy: 0.8 }),
    mtlx.materials.get("gold") ?? null,
];
const row2: Array<OpenPBRMaterial | null> = [
    new SkinMaterial({ detailNormalMap: createPoreNormalMap(), detailNormalTiling: 12 }),
    new OpenPBRMaterial({ baseColor: new Color(0xffffff), specularRoughness: 0.02, transmissionWeight: 1, transmissionColor: new Color(0x80c0ff), transmissionDepth: 1.2, transmissionThickness: 1.2 }),
    mixMaterials(steel, rust, 0.55),
    new OpenPBRMaterial({ baseColor: new Color(0xb0654a), specularRoughness: 0.8, heightMap: height, heightScale: 0.05, detailNormalMap: createPoreNormalMap(64, 0.8), detailNormalTiling: 6 }),
    null,
];
function place(m: OpenPBRMaterial | null, x: number, y: number): void {
    if (!m) {
        const eye = new Mesh(createEyeballGeometry(0.62), new EyeMaterial({ baseColorMap: iris }));
        eye.position.set(x, y, 0);
        scene.add(eye);
        return;
    }
    const mesh = new Mesh(new SphereGeometry(0.62, 64, 40), m);
    mesh.position.set(x, y, 0);
    mesh.castShadow = true;
    scene.add(mesh);
}
row1.forEach((m, i) => place(m, (i - 2) * 1.55, 1.75));
row2.forEach((m, i) => place(m, (i - 2) * 1.55, 0.45));
void PlaneGeometry;

onFrame(() => { renderer.render(scene, camera); });
