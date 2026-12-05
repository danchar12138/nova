// Example 10 / bench scene B2: a procedurally generated city used as the large-scene stress test (the Amazon Bistro is a multi-gigabyte
// download; this scene has a similar order of magnitude: ~9000 separate meshes, ~2.5 million triangles, 48 materials, 40000 instanced props).
// Everything is created from code, so it needs no downloads and is deterministic.
import {
    BoxGeometry, CylinderGeometry, DirectionalLight, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene,
    SphereGeometry, createSkyTexture, renderConfig,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.4, 0.7, 0.3] });
scene.backgroundEnvironment = true;

let seed = 12345;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

const materials: MeshStandardMaterial[] = [];
for (let i = 0; i < 48; i++) {
    const m = new MeshStandardMaterial({ roughness: 0.25 + random() * 0.7, metalness: random() < 0.2 ? 1 : 0 });
    m.color.setHSL(random(), 0.15 + random() * 0.4, 0.35 + random() * 0.35);
    materials.push(m);
}

const ground = new Mesh(new PlaneGeometry(900, 900), new MeshStandardMaterial({ color: 0x5a5a58, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const tower = new BoxGeometry(1, 1, 1);
const dome = new SphereGeometry(0.5, 40, 20);        // 1600 triangles
const column = new CylinderGeometry(0.5, 0.5, 1, 48, 4);
let meshes = 0;
for (let gx = -45; gx < 45; gx++) {
    for (let gz = -45; gz < 45; gz++) {
        if (random() < 0.12) continue;
        const x = gx * 9 + (random() - 0.5) * 2, z = gz * 9 + (random() - 0.5) * 2;
        const h = 4 + random() * random() * 60;
        const w = 4 + random() * 3;
        const body = new Mesh(tower, materials[(random() * 48) | 0]);
        body.scale.set(w, h, w);
        body.position.set(x, h / 2, z);
        body.castShadow = body.receiveShadow = true;
        scene.add(body);
        meshes++;
        if (random() < 0.55) {
            const top = new Mesh(random() < 0.5 ? dome : column, materials[(random() * 48) | 0]);
            const s = w * (0.6 + random() * 0.3);
            top.scale.set(s, s, s);
            top.position.set(x, h + s * 0.25, z);
            top.castShadow = top.receiveShadow = true;
            scene.add(top);
            meshes++;
        }
    }
}

// Instanced props along the streets.
const prop = new InstancedMesh(new SphereGeometry(0.4, 12, 8), materials[3], 40000);
const m4 = new Matrix4();
for (let i = 0; i < 40000; i++) {
    m4.makeTranslation((random() - 0.5) * 800, 0.4, (random() - 0.5) * 800);
    prop.setMatrixAt(i, m4);
}
prop.castShadow = prop.receiveShadow = true;
scene.add(prop);

const sun = new DirectionalLight(0xfff0dd, 5);
sun.position.set(120, 200, 80);
sun.lookAt(0, 0, 0);
sun.castShadow = true;
sun.shadow.distance = 300;
scene.add(sun);

console.log(`city: ${meshes} meshes`);
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.2, 2000);
(globalThis as any).renderer = renderer;
// The three fixed camera positions of the quality benchmarks (PLAN 11.3): `view=a|b|c`. Without a view the camera orbits the city.
const VIEWS: Record<string, { position: [number, number, number]; target: [number, number, number] }> = {
    a: { position: [150, 38, 0], target: [0, 12, 0] },          // the orbit's start: the city from the east
    b: { position: [22.5, 5, 85], target: [22.5, 14, 20] },       // street level along an avenue
    c: { position: [20, 160, 130], target: [0, 0, -20] },       // aerial view
};
const view = VIEWS[renderConfig.view];
renderer.setAnimationLoop((t) => {
    if (view) {
        camera.position.set(...view.position);
        camera.lookAt(...view.target);
    } else {
        const a = t / 8000;
        camera.position.set(Math.cos(a) * 150, 38 + Math.sin(a * 2) * 6, Math.sin(a) * 150);
        camera.lookAt(0, 12, 0);
    }
    renderer.render(scene, camera);
});
