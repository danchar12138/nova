// Example 13: many local lights. Eight coloured point lights circle a pillar field while a spot light sweeps the floor. Lights use physical
// units: point and spot intensity in candela.
import {
    BoxGeometry, Color, CylinderGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SpotLight, onFrame, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0x05060a);
const camera = new PerspectiveCamera(55, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 7, 14);
camera.lookAt(0, 0.5, 0);

const floor = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.6 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const pillar = new CylinderGeometry(0.35, 0.35, 3, 24);
for (let i = 0; i < 12; i++) {
    const p = new Mesh(pillar, new MeshStandardMaterial({ color: 0xdddddd, roughness: 0.4 }));
    const a = (i / 12) * Math.PI * 2;
    p.position.set(Math.cos(a) * 5, 1.5, Math.sin(a) * 5);
    scene.add(p);
}
scene.add(new Mesh(new BoxGeometry(2, 1, 2), new MeshStandardMaterial({ color: 0xcccccc, roughness: 0.3, metalness: 0.5 })));

const lamps: PointLight[] = [];
for (let i = 0; i < 8; i++) {
    const lamp = new PointLight(new Color().setHSL(i / 8, 0.9, 0.55), 120, 14);
    scene.add(lamp);
    lamps.push(lamp);
}
const spot = new SpotLight(0xffffff, 900, 0, Math.PI / 7, 0.5);
spot.position.set(0, 9, 0);
scene.add(spot);

onFrame(() => {
    const t = time.elapsed;
    lamps.forEach((l, i) => {
        const a = t * 0.5 + (i / 8) * Math.PI * 2;
        l.position.set(Math.cos(a) * 3.5, 1.4 + Math.sin(t + i) * 0.5, Math.sin(a) * 3.5);
    });
    spot.target.position.set(Math.sin(t * 0.7) * 5, 0, Math.cos(t * 0.7) * 5);
    renderer.render(scene, camera);
});
