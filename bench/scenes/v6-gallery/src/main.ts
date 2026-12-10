import { AmbientLight, Atmosphere, DirectionalLight, GLTFLoader, MeshStandardMaterial, Mesh, PerspectiveCamera,
    PlaneGeometry, Renderer, Scene, renderConfig } from "nova";

const renderer = new Renderer(), scene = new Scene();
const sky = new Atmosphere(), sun = new DirectionalLight(0xffffff, 3.2);
sky.sun = sun;
sky.setSunElevation(36, 135);
sun.castShadow = true;
renderer.atmosphere = sky;
renderer.toneMappingExposure = sky.suggestedExposure();
scene.add(sun, new AmbientLight(0xe3e9fa, .55));
const ground = new Mesh(new PlaneGeometry(45, 45), new MeshStandardMaterial({ color: 0x576248, roughness: .93 }));
ground.rotation.x = -Math.PI/2;
ground.receiveShadow = true;
scene.add(ground);
const loader = new GLTFLoader();
for (const [id, x, z] of [["tree",-5,-1], ["building",2,-2], ["rock",-2,2], ["surface",3,3]] as const) {
    loader.load(`assets/generated/${id}/${id}.glb`, ({ scene: asset }) => {
        asset.position.set(x, 0, z);
        asset.traverse((o) => { const m = o as Mesh; if (m.isMesh) m.castShadow = m.receiveShadow = true; });
        scene.add(asset);
    });
}
const camera = new PerspectiveCamera(43, renderer.width / renderer.height, .1, 150);
if (renderConfig.view === "materials") {
    camera.position.set(6, 2.8, 6);
    camera.lookAt(1, .45, 2.8);
} else {
    camera.position.set(6.5, 4.6, 15);
    camera.lookAt(-.8, 2.6, -1.5);
}
renderer.setAnimationLoop(() => renderer.render(scene, camera));
