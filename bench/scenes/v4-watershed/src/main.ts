import { createSpecies, legacyStyle } from "../../../../tests/fixtures/vegetation";
import {
    AmbientLight, Atmosphere, CylinderGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer,
    Scene, SphereGeometry, Terrain, Vegetation, WorldMaps, createWorldWater, registerState, renderConfig, settleWorldDebris,
} from "nova";

const maps = WorldMaps.load(".nova/watershed.nwm");
const renderer = new Renderer(), scene = new Scene();
const terrain = new Terrain({ maps });
terrain.tags.push("look:landform");
scene.add(terrain, createWorldWater(maps, 42_000));

const sky = new Atmosphere();
const sun = new DirectionalLight(0xfff2dc, 3.5);
sky.sun = sun;
sky.setSunElevation(48, 195);
sky.groundAlbedo = [0.11, 0.14, 0.075];
renderer.atmosphere = sky;
renderer.toneMappingExposure = sky.suggestedExposure();
renderer.autoExposure = false;
sun.castShadow = true;
sun.shadow.distance = 550;
scene.add(sun, new AmbientLight(0xc4d9ff, .3));

const canopy = createSpecies("conifer"), understory = createSpecies("broadleaf"), shrub = createSpecies("bush"), herb = createSpecies("grass");
canopy.maxHeight = understory.maxHeight = 9000;
canopy.clusterThreshold = 0;
understory.densityLayer = "subcanopy";
understory.scale = [.2, .55];
understory.spacing = 5.5;
shrub.maxHeight = herb.maxHeight = 9000;
const cover = { ...createSpecies("bush"), name: "groundcover", densityLayer: "groundcover" as const, scale: [.18, .36] as [number, number], maxHeight: 9000 };
const forest = new Vegetation({ ...legacyStyle(), terrain, maps, species: [canopy, understory, shrub, herb, cover], seed: 9 });
forest.tags.push("look:clustered-vegetation", "look:forest-strata");
scene.add(forest);

const camera = new PerspectiveCamera(46, renderer.width / renderer.height, 0.35, 6500);
const view = renderConfig.view;
const eye = view === "ground";
camera.position.set(eye ? -56 : 138, eye ? terrain.heightAt(-56, 370) + 1.65 : 2280, 370);
camera.lookAt(eye ? 0 : 18, eye ? terrain.heightAt(0, 195) + 1.1 : 2060, eye ? 195 : -330);

const scatter = [1.5, .62, .26].flatMap((radius, level) => Array.from({ length: 8 + level * 9 }, (_, i) => {
    const angle = i * 2.39996 + level * 7;
    const x = -63 + Math.cos(angle) * (7 + i*.43), z = 357 + Math.sin(angle) * (9 + i*.46);
    return { radius, position: [x, maps.sample("height", x, z) + radius + 1.2, z] as [number, number, number] };
}));
const settled = settleWorldDebris(maps, scatter);
const rockGeometry = new SphereGeometry(1, 7, 5);
const rockMaterial = new MeshStandardMaterial({ color: 0x625d50, roughness: .87 });
for (const pose of settled) {
    const rock = new Mesh(rockGeometry, rockMaterial);
    rock.scale.setScalar(pose.radius);
    rock.position.set(...pose.position);
    rock.quaternion.set(...pose.rotation);
    rock.groundContact = { depth: pose.radius*.4, groundY: terrain.heightAt(pose.position[0], pose.position[2]),
        color: terrain.contactColorAt(pose.position[0], pose.position[2]) };
    rock.castShadow = rock.receiveShadow = true;
    scene.add(rock);
}
const wood = new MeshStandardMaterial({ color: 0x674735, roughness: .93 });
const stump = new Mesh(new CylinderGeometry(.42, .57, .53, 9), wood);
stump.position.set(-54, terrain.heightAt(-54, 365) + .23, 365);
stump.castShadow = true;
scene.add(stump);
const watershedState = () => ({
    settled: settled.length, awake: settled.filter((p) => p.awake).length, visible: forest.counts,
    unsupported: settled.filter(({ position: [x, y, z], radius }) =>
        Math.abs(x) > maps.size / 2 || Math.abs(z) > maps.size / 2 || Math.abs(y - terrain.heightAt(x, z) - radius) > radius).length,
});
registerState("watershed", watershedState);
Object.assign(globalThis, { __v4Watershed: watershedState });

renderer.setAnimationLoop(() => {
    terrain.update(camera);
    forest.update(camera, 0);
    renderer.render(scene, camera);
});
