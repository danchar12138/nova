// Example 30: screen space refraction. MeshPhysicalMaterial with `transmission` bends the opaque scene behind it: clear glass, frosted glass
// (roughness blurs the view), and a tinted slab that absorbs light over its thickness. The scene seen through the glass is the opaque
// image of the same frame (transparent objects do not show through each other).
import {
    BoxGeometry, Color, DataTexture, DirectionalLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene,
    SphereGeometry, TorusGeometry, createSkyTexture, onFrame,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.4, 0.6, 0.5] });
scene.background = new Color(0x9ac0e8);
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 2.6, 8);
camera.lookAt(0, 1.0, 0);

const sun = new DirectionalLight(0xfff4e0, 3);
sun.position.set(4, 8, 5);
scene.add(sun);

// A checker floor and a row of colored bars behind the glass give the refraction something to bend.
const size = 64, data = new Uint8Array(size * size * 4);
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const v = ((x >> 3) + (y >> 3)) & 1 ? 235 : 70;
    data.set([v, v, v, 255], (y * size + x) * 4);
}
const checker = new DataTexture(data, size, size);
checker.colorSpace = "srgb"; checker.repeat = [6, 6]; checker.magFilter = "nearest";
const floor = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ map: checker, roughness: 0.8 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
[0xe03030, 0x30c040, 0x3050e0, 0xe0c030, 0xc040c0].forEach((c, i) => {
    const bar = new Mesh(new BoxGeometry(0.5, 2.4, 0.5), new MeshStandardMaterial({ color: c, roughness: 0.5 }));
    bar.position.set(-4 + i * 2, 1.2, -2.5);
    scene.add(bar);
});
const ring = new Mesh(new TorusGeometry(0.9, 0.25, 24, 64), new MeshStandardMaterial({ color: 0xf0a020, roughness: 0.3, metalness: 1 }));
ring.position.set(0, 1.1, -1.2);
scene.add(ring);

// Clear glass sphere: bends the scene upside down like a lens.
const glass = new Mesh(new SphereGeometry(1.0, 64, 32), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.02, transmission: 1, ior: 1.5, thickness: 2.0 }));
glass.position.set(-2.4, 1.0, 1.0);
scene.add(glass);
// Frosted glass sphere: roughness blurs what is behind it.
const frosted = new Mesh(new SphereGeometry(1.0, 64, 32), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.45, transmission: 1, ior: 1.45, thickness: 1.0 }));
frosted.position.set(0, 1.0, 1.4);
scene.add(frosted);
// Tinted slab: green absorption over 0.6 m.
const slab = new Mesh(new BoxGeometry(1.8, 2.0, 0.5), new MeshPhysicalMaterial({
    color: 0xffffff, roughness: 0.05, transmission: 1, ior: 1.5, thickness: 0.5, attenuationColor: new Color(0x40d060), attenuationDistance: 0.6,
}));
slab.position.set(2.6, 1.0, 1.0);
scene.add(slab);

onFrame(() => {
    renderer.render(scene, camera);
});
