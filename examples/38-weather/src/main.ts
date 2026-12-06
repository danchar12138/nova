// Example 38: day-night and weather. A Weather controller drives the sun, the cloud layer, the fog, rain/snow particles and the wetness of every
// surface. The scene is deterministic (frame counter clock): frames 0-120 sunny, then a 12 s transition to rain, then a transition to snow.
import {
    Atmosphere, BoxGeometry, CylinderGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, Weather,
    fs, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
renderer.atmosphere = atmosphere;
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 100000);
camera.position.set(0, 2.2, 9);
camera.lookAt(0, 3, -20);

const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 80;
scene.add(sun);
const weather = new Weather(renderer, { atmosphere, sun, timeOfDay: 15.5 });
weather.setWeather("clear");

// A road with grass either side, buildings and a few props.
const asphalt = new MeshStandardMaterial({ color: 0x3a3a3c, roughness: 0.85 });
const grass = new MeshStandardMaterial({ color: 0x4f6a35, roughness: 0.95 });
const concrete = new MeshStandardMaterial({ color: 0x9a9a96, roughness: 0.8 });
const paint = new MeshStandardMaterial({ color: 0xb03030, roughness: 0.35, metalness: 0.2 });
const ground = new Mesh(new PlaneGeometry(2000, 2000), grass);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
const road = new Mesh(new PlaneGeometry(8, 2000), asphalt);
road.rotation.x = -Math.PI / 2;
road.position.y = 0.01;
road.receiveShadow = true;
scene.add(road);
for (let i = 0; i < 12; i++) {
    const w = 5 + (i % 3) * 2, h = 6 + ((i * 7) % 5) * 3;
    const b = new Mesh(new BoxGeometry(w, h, w), concrete);
    b.position.set((i % 2 ? 1 : -1) * (9 + w / 2 + (i % 3)), h / 2, -6 - i * 12);
    b.castShadow = true;
    b.receiveShadow = true;
    scene.add(b);
}
for (let i = 0; i < 6; i++) {
    const car = new Mesh(new BoxGeometry(1.8, 1.2, 4), paint);
    car.position.set(i % 2 ? 2 : -2.2, 0.7, -4 - i * 10);
    car.castShadow = true;
    scene.add(car);
}
const post = new Mesh(new CylinderGeometry(0.1, 0.1, 5, 12), concrete);
post.position.set(4.6, 2.5, -2);
scene.add(post);
const ball = new Mesh(new SphereGeometry(0.6, 32, 16), new MeshStandardMaterial({ color: 0x3060c0, roughness: 0.3 }));
ball.position.set(1.6, 0.6, 1);
ball.castShadow = true;
scene.add(ball);

(globalThis as any).renderer = renderer;
(globalThis as any).weather = weather;
let started = false;
// Curves of the transition for the acceptance (P12-4): one sample per frame until frame 840, written once.
const curve: Record<string, number[]> = { coverage: [], sunlight: [], rain: [], fog: [], wetness: [], exposure: [] };
renderer.setAnimationLoop(() => {
    const frame = Math.round(time.elapsed * 60);
    if (frame >= 100 && frame < 840) {
        curve.coverage!.push(weather.state.coverage);
        curve.sunlight!.push(weather.state.sunlight);
        curve.rain!.push(weather.state.rain);
        curve.fog!.push(weather.state.fog);
        curve.wetness!.push(renderer.surfaceWeather.wetness);
        curve.exposure!.push(renderer.toneMappingExposure);
    } else if (frame === 840) fs.writeFile(".nova/p124.json", JSON.stringify({ first: 100, curve }));
    if (frame === 120 && !started) { started = true; weather.transitionTo("rain", 12); }
    if (frame === 1000) weather.transitionTo("snow", 12);
    weather.update(time.delta, camera);
    renderer.render(scene, camera);
});
