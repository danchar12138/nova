// Q-Displace (docs/roadmap-quality.md, Q9; ADR 0032): a rock face made by displacing a flat 4 x 3 m wall (fbm relief of up to 0.3 m) and baked into virtual
// geometry (`VirtualGeometry.bakeDisplaced`), compared with the same displaced triangles as an ordinary mesh (`dense`), rendered by the path tracing reference
// (`mode=reference`), and with the flat wall without relief (`flat`, the lighting error of the render mode alone).
//   view `face`: the wall at 3 m, the sun at a low angle (the relief shows in the shading and the silhouette), `edge`: the wall seen from the side at a grazing angle.
// Flags (`view=face-dense`): `dense` ordinary Mesh of the displaced triangles, `flat` the undisplaced wall, `eN` maximum edge length in mm (default 20), `errN` virtual geometry error in hundredths of a pixel (default 100), `log`.
import { BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh, createSkyTexture, displaceGeometry, fbm3, renderConfig } from "nova";
import type { BufferGeometry } from "nova";

const renderer = new Renderer();
const scene = new Scene();
const [viewName, ...flags] = renderConfig.view.split("-");
const view = viewName === "edge" ? "edge" : "face";
let dense = false, flat = false, maxEdge = 0.02, log = false;
for (const f of flags) {
    if (f === "dense") dense = true;
    else if (f === "flat") flat = true;
    else if (f === "log") log = true;
    else if (/^err\d+$/.test(f)) renderer.virtualGeometry.settings.errorPixels = Number(f.slice(3)) / 100;
    else if (/^e\d+$/.test(f)) maxEdge = Number(f.slice(1)) / 1000;
}

scene.environment = createSkyTexture({ sunDirection: [0.8, 0.35, 0.4] });
scene.backgroundEnvironment = true;
const sun = new DirectionalLight(0xfff0dd, 4);
sun.position.set(0.8 * 30, 0.35 * 30, 0.4 * 30);
sun.lookAt(0, 0, 0);
sun.castShadow = true;
scene.add(sun);

const material = new MeshStandardMaterial({ color: 0xb4a898, roughness: 0.85, metalness: 0 });
const height = (u: number, v: number): number => 0.5 + 0.5 * fbm3(u * 7, v * 5.25, 1.7, { seed: 5, octaves: 6 });
const source = new PlaneGeometry(4, 3, 4, 3);

let wall: Mesh | VirtualMesh;
let info = "flat";
if (flat) {
    wall = new Mesh(source, material);
} else {
    const options = { height, scale: 0.3, maxEdge };
    if (dense) {
        const g = displaceGeometry(source, options) as BufferGeometry & { displaceStats: { triangles: number; passes: number } };
        info = `dense ${g.displaceStats.triangles} triangles in ${g.displaceStats.passes} passes`;
        wall = new Mesh(g, material);
    } else {
        const t0 = performance.now();
        const geo = VirtualGeometry.bakeDisplaced(`.nova/vg/q-displace-e${Math.round(maxEdge * 1000)}.nvg`, [{ geometry: source, displacement: options }]);
        info = `virtual ${geo.triangles} triangles, ${geo.pageCount} pages, ${(geo.fileBytes / 1e6).toFixed(1)} MB, baked in ${((performance.now() - t0) / 1000).toFixed(1)} s`;
        wall = new VirtualMesh(geo, 0, material);
    }
}
wall.position.set(0, 1.5, 0);
scene.add(wall);
const floor = new Mesh(new PlaneGeometry(14, 14), new MeshStandardMaterial({ color: 0x70705c, roughness: 1 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const pillar = new Mesh(new BoxGeometry(0.6, 2.2, 0.6), new MeshStandardMaterial({ color: 0x8c3b2e, roughness: 0.7 }));
pillar.position.set(-2.8, 1.1, 1.4);
scene.add(pillar);
console.log(`displacement: ${info}`);

const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.05, 100);
if (view === "face") camera.position.set(0.3, 1.6, 3.2); else camera.position.set(4.2, 1.5, 1.6);
camera.lookAt(0, 1.5, 0);
let frame = 0;
renderer.setAnimationLoop(() => {
    frame++;
    renderer.render(scene, camera);
    if (log && frame % 30 === 0) console.log(`frame ${frame} ${JSON.stringify(renderer.virtualGeometry.stats)}`);
});
