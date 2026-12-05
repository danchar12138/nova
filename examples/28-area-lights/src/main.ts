// Example 28: area lights and light profiles. A rectangle light (luminance in nits), a spherical lamp (point light with a radius), a spot light
// shaped by an IES photometric profile, a spot light with a projected cookie, and a light function that makes one lamp flicker.
// The rectangle light is exact for diffuse and uses a representative point for the specular highlight; the reference path tracer
// (`mode=reference`) samples the same lights, so the images can be compared with FLIP.
import {
    BoxGeometry, Color, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, RectAreaLight, Renderer, Scene, SphereGeometry, SpotLight,
    TextureUsage, createTexture, onFrame, parseIes,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0x04050a);
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 3.2, 9);
camera.lookAt(0, 1.3, 0);

const floor = new Mesh(new PlaneGeometry(30, 30), new MeshStandardMaterial({ color: 0x8a8a8a, roughness: 0.35 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const wall = new Mesh(new PlaneGeometry(30, 12), new MeshStandardMaterial({ color: 0xb0b0b0, roughness: 0.7 }));
wall.position.set(0, 6, -4);
scene.add(wall);
const box = new Mesh(new BoxGeometry(1.4, 1.4, 1.4), new MeshStandardMaterial({ color: 0xd8d0c0, roughness: 0.5 }));
box.position.set(-3.2, 0.7, 0);
scene.add(box);
const ball = new Mesh(new SphereGeometry(0.8, 48, 24), new MeshStandardMaterial({ color: 0xffffff, roughness: 0.12, metalness: 1 }));
ball.position.set(0, 0.8, 0.5);
scene.add(ball);
const ball2 = new Mesh(new SphereGeometry(0.7, 48, 24), new MeshStandardMaterial({ color: 0x4d78c8, roughness: 0.6 }));
ball2.position.set(3.2, 0.7, 0);
scene.add(ball2);

// Rectangle light 1.8 m x 0.9 m (luminance 12 nits at this scene scale: the sun is 3 lux) above the middle, facing down.
const softbox = new RectAreaLight(0xfff2e0, 12, 1.8, 0.9);
softbox.position.set(0, 3.6, 1.5);
softbox.rotation.x = -Math.PI / 2;
softbox.castShadow = true;
scene.add(softbox);

// A spherical lamp: a point light with a radius gives a round highlight and soft specular.
const lamp = new PointLight(0x66aaff, 14, 0);
lamp.radius = 0.25;
lamp.position.set(3.2, 2.2, 1.8);
lamp.castShadow = true;
scene.add(lamp);
scene.add(Object.assign(new Mesh(new SphereGeometry(0.25, 24, 12), new MeshStandardMaterial({ color: 0x000000, emissive: new Color(0x66aaff), emissiveIntensity: 6 })), { position: lamp.position }));

// A synthetic IES profile (a narrow downlight with a bright ring), written as LM-63 text.
const angles = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90];
const candela = angles.map((a) => Math.round(1000 * (0.25 + 0.75 * Math.exp(-Math.pow((a - 30) / 12, 2)))));
const ies = parseIes([
    "IESNA:LM-63-2002", "TILT=NONE",
    `1 1000 1 ${angles.length} 1 1 2 0.1 0.1 0.1`, "1 1 0", angles.join(" "), "0", candela.join(" "),
].join("\n"));
const downlight = new SpotLight(0xfff0d0, 70, 0, Math.PI / 3, 0.3);
downlight.ies = ies;
downlight.position.set(-3.2, 4, 1.5);
downlight.target.position.set(-3.2, 0, 0.5);
downlight.castShadow = true;
scene.add(downlight);
scene.add(downlight.target);

// A spot light with a cookie: a ring pattern projected on the wall.
const size = 64;
const pattern = new Float32Array(size * size * 4);
for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
        const r = Math.hypot(x - size / 2 + 0.5, y - size / 2 + 0.5) / (size / 2);
        const v = Math.abs(r - 0.6) < 0.12 || r < 0.15 ? 1 : 0;
        pattern.set([v, v, v, 1], (y * size + x) * 4);
    }
}
const cookie = createTexture({ width: size, height: size, format: "rgba32float", usage: TextureUsage.Sampled, name: "cookie" });
cookie.write(pattern);
const projector = new SpotLight(0xffd8a0, 90, 0, Math.PI / 8, 0.05);
projector.cookie = cookie;
projector.position.set(0, 2.5, 6);
projector.target.position.set(0, 2.5, -4);
scene.add(projector);
scene.add(projector.target);

// A light function: this lamp flickers.
const flicker = new PointLight(0xff9040, 8, 0);
flicker.position.set(-1.6, 1.2, 2.4);
flicker.lightFunction = (t) => (renderer.mode === "reference" ? 1 : 0.75 + 0.25 * Math.sin(t * 17) * Math.sin(t * 5.3));   // steady for the converged reference
scene.add(flicker);

onFrame(() => {
    renderer.render(scene, camera);
});
