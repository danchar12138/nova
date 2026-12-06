// B8 (PLAN 11.1): OpenPBR spheres. `render.material` = -1 shows the whole array; N shows only material N, filling the frame, in the setting of the CPU
// reference (tools/nova_tools/openpbr_ref.py): a uniform sky of radiance 1 (ambient illuminance pi, white background), the sun, no tone mapping.
import { AmbientLight, Color, DirectionalLight, Mesh, NoToneMapping, OpenPBRMaterial, PerspectiveCamera, Renderer, Scene, SphereGeometry, onFrame, renderConfig } from "nova";
import { MaterialXLoader } from "nova";
import { B8 } from "./materials";

const index = (renderConfig.extra.material as number | undefined) ?? -1;
const renderer = new Renderer();
renderer.autoExposure = false;
if (index >= 0) {
    renderer.toneMapping = NoToneMapping;
    renderer.toneMappingExposure = 0.6;
}
const scene = new Scene();
scene.background = new Color(index >= 0 ? 0xffffff : 0x202428);
scene.add(new AmbientLight(0xffffff, Math.PI));
const camera = new PerspectiveCamera(index >= 0 ? 30 : 40, renderer.width / renderer.height, 0.1, 100);

function add(i: number, x: number, y: number): void {
    const m = B8[i]!;
    // `render.mtlx`: a directory with one MaterialX file per material (written by tools/nova_tools/b8_mtlx.py); the material then comes from the importer.
    const mtlx = renderConfig.extra.mtlx as string | undefined;
    const material = mtlx ? new MaterialXLoader().load(`${mtlx}/${m.name}.mtlx`).materials.get(m.name)! : new OpenPBRMaterial(m.params as never);
    const sphere = new Mesh(new SphereGeometry(0.9, 96, 48), material);
    sphere.position.set(x, y, 0);
    scene.add(sphere);
}

if (index >= 0) {
    add(index, 0, 0);
    camera.position.set(0, 0, 3.6);
    if (B8[index]!.sun) {
        const sun = new DirectionalLight(0xfff4e0, 3.0);
        sun.position.set(2, 3, 4);
        scene.add(sun);
    }
} else {
    for (let i = 0; i < B8.length; i++) add(i, (i % 5 - 2) * 2.2, i < 5 ? 1.2 : -1.2);
    const sun = new DirectionalLight(0xfff4e0, 3.0);
    sun.position.set(2, 3, 4);
    scene.add(sun);
    camera.position.set(0, 0, 12);
}
camera.lookAt(0, 0, 0);
onFrame(() => renderer.render(scene, camera));
