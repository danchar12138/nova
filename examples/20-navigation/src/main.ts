// Example 20: navigation. A crowd of 12 agents walks from one side of a wall to the other through a door; at frame 150 the door
// closes (only the tiles around it are re-baked) and the agents are sent to the other side of the wall again: the off-mesh link at
// x = 10 (a jump over the wall) is their way. The coloured lines are the navigation mesh. `tests/nav.test.ts` checks paths,
// re-baking and determinism.
import { AmbientLight, BoxGeometry, CylinderGeometry, Crowd, DebugView, DirectionalLight, Mesh, MeshStandardMaterial, NavMesh, PerspectiveCamera, Renderer, Scene, createSkyTexture, onFrame, onFixedUpdate, time } from "nova";
import { level } from "./level";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 200);
camera.position.set(0, 34, 26);
camera.lookAt(0, 0, 2);
const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-15, 30, 10);
scene.add(sun, new AmbientLight(0xffffff, 0.2));

const floor = new Mesh(new BoxGeometry(40, 1, 40), new MeshStandardMaterial({ color: 0x7a8a7a, roughness: 0.9 }));
floor.position.set(0, -0.5, 0);
const wallMaterial = new MeshStandardMaterial({ color: 0xb08060, roughness: 0.7 });
const wallLeft = new Mesh(new BoxGeometry(19, 3, 1), wallMaterial);
wallLeft.position.set(-10.5, 1.5, 0);
const wallRight = new Mesh(new BoxGeometry(19, 3, 1), wallMaterial);
wallRight.position.set(10.5, 1.5, 0);
const door = new Mesh(new BoxGeometry(2, 3, 1), new MeshStandardMaterial({ color: 0x805030, roughness: 0.5 }));
door.position.set(0, 1.5, 0);
door.visible = false;
scene.add(floor, wallLeft, wallRight, door);

const nav = NavMesh.build(level(true), { agentRadius: 0.4, agentHeight: 1.8, cellSize: 0.25, offMeshLinks: [10, 0, -1.5, 10, 0, 1.5, 0.5] });
const crowd = new Crowd(nav, { maxAgents: 32 });
const agentMesh = new Map<number, Mesh>();
for (let i = 0; i < 12; i++) {
    const id = crowd.addAgent({ position: [-9 + (i % 4) * 1.2, 0, -9 + Math.floor(i / 4) * 1.2], maxSpeed: 4 });
    const m = new Mesh(new CylinderGeometry(0.4, 0.4, 1.8, 16), new MeshStandardMaterial({ color: 0x4060d0, roughness: 0.4 }));
    scene.add(m);
    agentMesh.set(id, m);
    crowd.setTarget(id, [8, 0, 8]);
}

const debug = new DebugView(renderer);
let closed = false;
onFixedUpdate((dt) => {
    if (!closed && time.frame >= 150) {
        closed = true;
        door.visible = true;
        nav.rebuild(level(false), [-1.5, -1, -1], [1.5, 3, 1]);
        for (const id of agentMesh.keys()) crowd.setTarget(id, [-8, 0, 8]);
    }
    crowd.update(dt);
});
onFrame(() => {
    crowd.forEachAgent((i, x, y, z) => agentMesh.get(i)?.position.set(x, y + 0.9, z));
    debug.nav(nav);
    renderer.render(scene, camera);
    debug.render(camera);
});
