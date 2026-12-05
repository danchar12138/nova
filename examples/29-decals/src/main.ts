// Example 29: decals. Projected boxes paint textures onto the surfaces inside them: road markings on the floor, a dirt splat that spans the
// floor and a wall, bullet holes with a normal map, and an emissive sign. Decals change base color, normal, roughness and emission when the
// surface is shaded, and are binned into screen tiles, so hundreds of them cost little.
import {
    BoxGeometry, DataTexture, Decal, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry,
    Color, createSkyTexture, onFrame,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.5, 0.7, 0.4] });
scene.background = new Color(0x8fb4e0);
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 3.0, 8.5);
camera.lookAt(0, 1.2, 0);

const sun = new DirectionalLight(0xfff4e0, 3);
sun.position.set(5, 8, 4);
scene.add(sun);

const floor = new Mesh(new PlaneGeometry(30, 30), new MeshStandardMaterial({ color: 0x555a60, roughness: 0.9 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const wall = new Mesh(new BoxGeometry(14, 6, 0.4), new MeshStandardMaterial({ color: 0xb8b0a4, roughness: 0.85 }));
wall.position.set(0, 3, -3);
scene.add(wall);
const ball = new Mesh(new SphereGeometry(0.9, 48, 24), new MeshStandardMaterial({ color: 0xc8c8c8, roughness: 0.4 }));
ball.position.set(2.4, 0.9, 1.0);
scene.add(ball);

// ---- procedural textures (rgba8) -------------------------------------------------------------------------------------------------------
function texture(size: number, fill: (u: number, v: number) => [number, number, number, number], srgb: boolean): DataTexture {
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const c = fill((x + 0.5) / size, (y + 0.5) / size);
            for (let k = 0; k < 4; k++) data[(y * size + x) * 4 + k] = Math.round(Math.max(0, Math.min(1, c[k]!)) * 255);
        }
    }
    const t = new DataTexture(data, size, size);
    t.colorSpace = srgb ? "srgb" : "linear";
    t.wrapS = t.wrapT = "clamp";
    return t;
}
const hash = (x: number, y: number): number => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
const noise = (u: number, v: number, f: number): number => {
    const x = u * f, y = v * f, ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    const a = hash(ix, iy), b = hash(ix + 1, iy), c = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
};

// Dashed lane marking: white dashes with worn edges.
const lane = texture(128, (u, v) => {
    const dash = u > 0.42 && u < 0.58 && ((v * 4) % 1) < 0.62 ? 1 : 0;
    const wear = 0.55 + 0.45 * noise(u, v, 24);
    return [0.9, 0.9, 0.85, dash * wear];
}, true);
// Dirt splat: an irregular blob with soft edges.
const dirt = texture(128, (u, v) => {
    const r = Math.hypot(u - 0.5, v - 0.5) * 2;
    const edge = 0.75 + 0.25 * (noise(u, v, 6) - 0.5) * 2 - r;
    return [0.16, 0.11, 0.07, Math.max(0, Math.min(1, edge * 3.5)) * (0.65 + 0.35 * noise(u, v, 20))];
}, true);
// Bullet hole: dark crater with a raised rim; the normal map carries the shape.
const holeAlpha = (u: number, v: number): number => Math.max(0, Math.min(1, (0.46 - Math.hypot(u - 0.5, v - 0.5)) * 12));
const holeColor = texture(64, (u, v) => {
    const r = Math.hypot(u - 0.5, v - 0.5);
    const c = r < 0.14 ? 0.02 : 0.12 + 0.2 * r;
    return [c, c, c, holeAlpha(u, v)];
}, true);
const holeNormal = texture(64, (u, v) => {
    const dx = u - 0.5, dy = 0.5 - v, r = Math.hypot(dx, dy);
    // Height h(r): a bowl inside radius 0.14, a rim up to 0.26. Slope along the radial direction.
    const slope = r < 0.14 ? -(r / 0.14) * 1.4 : r < 0.26 ? (1 - (r - 0.14) / 0.12) * 1.2 : 0;
    const nx = r > 1e-4 ? (dx / r) * -slope : 0, ny = r > 1e-4 ? (dy / r) * -slope : 0;
    const len = Math.hypot(nx, ny, 1);
    return [nx / len * 0.5 + 0.5, ny / len * 0.5 + 0.5, 1 / len * 0.5 + 0.5, 1];
}, false);
// Sign: an arrow, emitted.
const arrow = texture(64, (u, v) => {
    const inShaft = u > 0.15 && u < 0.6 && Math.abs(v - 0.5) < 0.12;
    const inHead = u >= 0.55 && Math.abs(v - 0.5) < (0.9 - u) * 0.9 && u < 0.9;
    return [0.2, 1, 0.45, inShaft || inHead ? 1 : 0];
}, true);

// Floor decals lie flat: the decal's local +Z axis points up (rotation -90 degrees around X, like a plane).
const flat = (d: Decal, x: number, z: number, turn = 0): Decal => {
    d.position.set(x, 0.1, z);
    d.rotation.set(-Math.PI / 2, 0, turn);
    scene.add(d);
    return d;
};
for (let i = 0; i < 3; i++) flat(new Decal({ map: lane, width: 1.4, height: 4, depth: 0.5, roughness: 0.6 }), -4.2, 3.2 - i * 3.9);
// A dirt splat across the corner of the floor and the wall: one box, projected onto both surfaces.
const splat = new Decal({ map: dirt, width: 3.4, height: 3.4, depth: 3.2, roughness: 1 });
splat.position.set(-0.8, 0.9, -2.6);
splat.rotation.set(-Math.PI / 4, 0, 0.5);
scene.add(splat);
// A second splat on the ball (decals project onto curved surfaces too).
const ballSplat = new Decal({ map: dirt, width: 1.4, height: 1.4, depth: 1.2, roughness: 1 });
ballSplat.position.set(2.0, 1.4, 1.8);
ballSplat.lookAt(0, 1, 6);
scene.add(ballSplat);

// Bullet holes on the wall (the wall faces +Z), each with the normal map; local +Z points out of the wall.
[[1.8, 2.3], [2.3, 2.0], [1.4, 1.7], [2.0, 1.3], [2.7, 2.6]].forEach(([x, y], i) => {
    const hole = new Decal({ map: holeColor, normalMap: holeNormal, width: 0.32 + 0.05 * (i % 2), height: 0.32 + 0.05 * (i % 2), depth: 0.3, roughness: 0.9 });
    hole.position.set(x!, y!, -2.78);
    hole.rotation.z = i * 1.3;
    scene.add(hole);
});

// An emissive arrow sign on the wall.
const sign = new Decal({ map: arrow, width: 1.6, height: 1.6, depth: 0.3, emissive: 0x33ff77, emissiveIntensity: 8, roughness: 0.3 });
sign.position.set(-3.0, 2.4, -2.78);
scene.add(sign);

onFrame(() => {
    renderer.render(scene, camera);
});
