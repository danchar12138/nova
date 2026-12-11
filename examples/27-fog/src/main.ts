// Example 27: volumetric fog and light shafts with a static camera. A low sun shines through a colonnade: the cascaded shadow maps carve
// shafts into the exponential height fog; a fog bank (ellipsoid) and a tinted haze (box) are local FogVolumes; a point light scatters in the
// fog too. The fog is a froxel volume (160 x 90 x 64) smoothed over frames by temporal reprojection, so the image is steady when nothing moves.
// The atmosphere gives the sky and the sunlight color; the fog comes after its aerial perspective.
import {
    Atmosphere, BoxGeometry, DirectionalLight, FogVolume, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene,
    SphereGeometry,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.setSunElevation(11, 38);   // low sun, to the right of straight ahead
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = 1;

const fog = renderer.fog;
fog.enabled = true;
renderer.reference.fog = fog;    // mode=reference integrates the same fog, not the froxel post effect
fog.density = 0.014;         // 1/m at the ground: about 70 m of visibility
fog.heightFalloff = 0.12;    // thins out above the ground
fog.anisotropy = 0.72;       // strong forward scattering: shafts when looking toward the sun
fog.far = 140;
fog.add(new FogVolume({ shape: "ellipsoid", position: [-7, 1.2, -8], size: [10, 3.5, 9], density: 0.16, color: [0.92, 0.95, 1], edge: 0.7 }));
fog.add(new FogVolume({ shape: "box", position: [6.5, 1.5, -5], size: [5, 3, 6], density: 0.12, color: [1, 0.72, 0.5], edge: 0.6, rotationY: 0.5 }));

const camera = new PerspectiveCamera(52, renderer.width / renderer.height, 0.1, 5000);
camera.position.set(0, 1.7, 7);
camera.lookAt(1.5, 3, -20);

const ground = new Mesh(new PlaneGeometry(2000, 2000), new MeshStandardMaterial({ color: 0x6d6a5e, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// Colonnade: eight pillars and a roof with gaps, 14 m from the camera.
const stone = new MeshStandardMaterial({ color: 0xb8b1a4, roughness: 0.8 });
for (let i = 0; i < 8; i++) {
    const pillar = new Mesh(new BoxGeometry(1.2, 9, 1.2), stone);
    pillar.position.set(-12.6 + i * 3.6, 4.5, -12);
    pillar.castShadow = true;
    pillar.receiveShadow = true;
    scene.add(pillar);
}
for (let i = 0; i < 4; i++) {
    const beam = new Mesh(new BoxGeometry(5.2, 0.8, 7), stone);
    beam.position.set(-10.8 + i * 7.2, 9.4, -12);
    beam.castShadow = true;
    beam.receiveShadow = true;
    scene.add(beam);
}
const ball = new Mesh(new SphereGeometry(1, 48, 24), new MeshStandardMaterial({ color: 0xcc6644, roughness: 0.35 }));
ball.position.set(2.5, 1, -2);
ball.castShadow = true;
scene.add(ball);

const sun = new DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.shadow.distance = 120;
sun.shadow.mapSize.set(4096, 4096);
scene.add(sun);
atmosphere.sun = sun;

const lamp = new PointLight(0xffa860, 60, 18);   // 60 cd, reaches 18 m
lamp.position.set(3.5, 1.6, -6);
scene.add(lamp);

(globalThis as any).renderer = renderer;
renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
});
