// Simulation starter. Run it as a picture:      nova run <project>
// ...or a hundred times as statistics:           nova sim <project> --runs=100 --speed=max
// The rules are in world.ts. Under `nova sim` nothing is drawn: the game steps as fast as it can, reports its result with
// `sim.report` and ends the run with `sim.finish`; `nova sim` prints mean, spread and percentiles over all runs.
// To compare settings, change the numbers in `new World(...)` below (or the params, while the picture runs: nova ctl param.set).
import { Matrix4, MeshBasicMaterial, BoxGeometry, InstancedMesh, OrthographicCamera, Renderer, Scene, onFixedUpdate, onFrame, param, sim } from "nova";
import { SIZE, World } from "./world";

const follow = param("follow", 0.8, { min: 0, max: 1 });
const ants = param("ants", 40, { min: 1, max: 500, step: 1 });
const world = new World({ follow: follow.value, ants: ants.value });
(globalThis as unknown as { world: World }).world = world;   // reachable from `nova ctl eval`

onFixedUpdate(() => {
    if (world.finished) return;
    // Under `nova sim` several steps per frame make the runs short.
    for (let i = 0; i < (sim.seeded ? 4 : 1); i++) world.step();
    if (world.finished) {
        sim.report(world.result());
        if (sim.seeded) sim.finish();
    }
});

if (!sim.seeded) {
    const renderer = new Renderer();
    const scene = new Scene();
    const camera = new OrthographicCamera(0, SIZE, SIZE, 0, -10, 10);
    const cell = new BoxGeometry(0.9, 0.9, 0.1);
    const mesh = (color: number, count: number): InstancedMesh => {
        const m = new InstancedMesh(cell, new MeshBasicMaterial({ color }), count);
        scene.add(m);
        return m;
    };
    const foodMesh = mesh(0x66cc66, SIZE * SIZE);
    const scentMesh = mesh(0x335577, SIZE * SIZE);
    const antMesh = mesh(0xf0f0f0, world.ants.length);
    const nestMesh = mesh(0xd08030, 1);
    const m = new Matrix4();
    nestMesh.setMatrixAt(0, m.makeTranslation(world.nest.x + 0.5, world.nest.y + 0.5, 0.2));
    nestMesh.instanceMatrixNeedsUpdate = true;
    const hidden = new Matrix4().makeScale(0, 0, 0);

    onFrame(() => {
        for (let i = 0; i < SIZE * SIZE; i++) {
            const x = i % SIZE, y = (i / SIZE) | 0;
            foodMesh.setMatrixAt(i, world.food[i]! > 0 ? m.makeTranslation(x + 0.5, y + 0.5, 0.1) : hidden);
            scentMesh.setMatrixAt(i, world.scent[i]! > 0.2 ? m.makeTranslation(x + 0.5, y + 0.5, 0) : hidden);
        }
        world.ants.forEach((a, i) => antMesh.setMatrixAt(i, m.makeTranslation(a.x + 0.5, a.y + 0.5, 0.3)));
        foodMesh.instanceMatrixNeedsUpdate = scentMesh.instanceMatrixNeedsUpdate = antMesh.instanceMatrixNeedsUpdate = true;
        renderer.render(scene, camera);
    });
}
