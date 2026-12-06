import { AmbientLight, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, createSkyTexture, createHumanoid, onFrame, time } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(35, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.3, 4.5);
camera.lookAt(0, 0.95, 0);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-4, 8, 6);
sun.castShadow = true;
scene.add(sun, new AmbientLight(0xffffff, 0.2));
const floor = new Mesh(new BoxGeometry(14, 0.2, 14), new MeshStandardMaterial({ color: 0x778877, roughness: 0.9 }));
floor.position.y = -0.1;
floor.receiveShadow = true;
scene.add(floor);
const hero = createHumanoid();
scene.add(hero.root);
hero.animator.play("walk");
onFrame(() => {
    hero.animator.update(time.delta);
    hero.update();
    hero.root.rotation.y = 0.6;
    renderer.render(scene, camera);
});
