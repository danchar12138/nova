import {
    DirectionalLight, DirectionalShadowMaps, DoubleSide, Group, InstancedMesh, Mesh, MeshPhysicalMaterial, PerspectiveCamera,
    PlaneGeometry, Renderer, Scene, SceneAccel, fitShadowCascades, type ShadowCascade,
} from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("shadow inputs > scene transforms, coverage and raw projections agree without a renderer", () => {
    const root = new Group(), camera = new PerspectiveCamera(50, 1, 0.25, 9), sun = new DirectionalLight();
    root.add(camera, sun.target);
    root.position.z = 4;
    sun.position.set(3, 2, 8);
    sun.shadow.mapSize.setScalar(96);
    const spheres = new Float64Array([0, 1, 6, 2]);
    const automatic = fitShadowCascades(camera, sun, spheres);
    expect(automatic.length).toBe(4);
    expect(automatic[3]!.far).toBe(9);
    expect(camera.matrixWorld.elements[14]).toBe(4);
    expect(automatic).toEqual(fitShadowCascades(camera, { x: -3, y: -2, z: -4 }, automatic.map(c => c.far),
        96, spheres, sun.shadow.transition, sun.shadow.rotation));
    sun.shadow.distance = 2;
    sun.shadow.splits = new Float32Array([1, 3, 6]);
    root.position.z++;
    const edited = fitShadowCascades(camera, sun, spheres);
    expect(edited.map(c => c.far)).toEqual([1, 3, 6]);
    expect(edited[1]!.blendStart).toBeCloseTo(2.8);
    expect(edited).toEqual(fitShadowCascades(camera, sun.getLightDirection(), [1, 3, 6], 96, spheres, 0.1, Math.PI / 8));
    expect(camera.matrixWorld.elements[14]).toBe(5);
    for (const splits of [[], [1, 1], [1, 1 + 1e-10], [NaN], [camera.near]]) {
        sun.shadow.splits = splits;
        expect(() => fitShadowCascades(camera, sun)).toThrow("NV-RENDER-0001");
    }
    sun.shadow.splits = null;
    sun.shadow.distance = camera.near;
    expect(() => fitShadowCascades(camera, sun)).toThrow("shadow.distance");
    sun.shadow.distance = 4;
    sun.shadow.mapSize.y = 64;
    expect(() => fitShadowCascades(camera, sun)).toThrow("square");
});

it("shadow inputs > malformed replacement data leaves the previous depth table live", () => {
    const sun = new DirectionalLight(), table = new DirectionalShadowMaps();
    sun.shadow.splits = [1, 3]; sun.shadow.mapSize.setScalar(32);
    const [a, b] = fitShadowCascades(new PerspectiveCamera(), sun);
    try {
        const previous = table.update([a!, b!], sun.shadow), buffer = table.dataBuffer;
        const invalid: Partial<ShadowCascade>[] = [
            { planes: new Float32Array(23) }, { planes: new Float32Array(24) }, { planes: b!.planes.slice().fill(NaN, 3, 4) },
            { clipFromWorld: new Float32Array(16) }, { clipFromWorld: b!.clipFromWorld.slice().fill(1, 11, 12) },
            { size: 16385 }, { rotation: NaN }, { near: 1.5 },
            { far: 1 + 1e-10, blendStart: 1 }, { texelWorld: 1e-60 }, { depthRange: Infinity },
        ];
        for (const change of invalid) {
            expect(() => table.update([a!, { ...b!, ...change }])).toThrow(/NV-RENDER-0001.*cascade 1/);
            expect(table.dataBuffer === buffer).toBe(true);
            expect(table.receiverSettings?.bias).toBe(0.25);
            expect(previous.every((p, i) => !p.depth.disposed && p.depth === buffer.sampledTextures[i])).toBe(true);
        }
        expect(table.update([a!])[0]!.depth === previous[0]!.depth).toBe(true);
        expect(previous[1]!.depth.disposed).toBe(true);
    } finally { table.dispose(); }
});

// The camera sees the receiver at depth 3. Its shadow ray crosses the blocker at (1,0,1).
function shadowView() {
    const scene = new Scene(), camera = new PerspectiveCamera(36, 1, 0.05, 20);
    const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    renderer.mode = "raster";
    renderer.autoExposure = renderer.ao.enabled = renderer.gi.enabled = renderer.caustics.enabled = renderer.rayTracedShadows = false;
    camera.position.z = 3;
    const sun = new DirectionalLight(0xffffff, 4 * Math.PI);
    sun.position.set(1, 0, 1); sun.castShadow = true; sun.angularSize = sun.shadow.contactLength = 0;
    sun.shadow.mapSize.setScalar(128); sun.shadow.distance = 10;
    const receiver = new Mesh(new PlaneGeometry(3, 3), new MeshPhysicalMaterial({ roughness: 1, specularIntensity: 0 }));
    const caster = new Mesh(new PlaneGeometry(0.9, 0.9), new MeshPhysicalMaterial({ side: DoubleSide }));
    caster.position.set(1, 0, 1); caster.castShadow = receiver.receiveShadow = true;
    scene.add(sun, receiver, caster);
    const sample = async () => {
        renderer.render(scene, camera);
        const rgb = (await renderer.sceneColor.readFloats("rgb")).pixels;
        return rgb[(16 * 32 + 16) * 3]!;
    };
    return { renderer, sun, scene, camera, sample, caster, receiver };
}

it("shadow inputs > change only split data, replace culling, recover and restore automatic fitting", async () => {
    const { renderer, sun, camera, scene, sample } = shadowView();
    const rows: object[] = [];
    const measure = async (label: string, lit: boolean, count: number) => {
        const red = await sample(), maps = renderer.graphicsSnapshot()!.shadowMaps[0]!;
        rows.push({ label, red, maps });
        expect(maps.cascades.length).toBe(count);
        expect(maps.depthBytes).toBe(count * 128 * 128 * 4);
        if (lit) expect(red).toBeGreaterThan(1);
        else expect(red).toBeLessThan(0.01);
    };
    try {
        sun.shadow.splits = [2];
        await measure("outside", true, 1);
        sun.shadow.splits = [0.5, 1, 1.5, 2, 5];
        await measure("last of five", false, 5);
        sun.shadow.splits = [5];
        let saved: ShadowCascade[] = [];
        renderer.shadowCascades = (view, light, bounds) => {
            expect(view === camera && light === sun).toBe(true);
            expect(Array.from(bounds.slice(0, 3))).toEqual([1, 0, 1]);
            saved = fitShadowCascades(view, light, bounds);
            bounds.fill(NaN);
            const planes = saved[0]!.planes.slice();
            planes[3] = -1000;
            return [{ ...saved[0]!, planes }];
        };
        await measure("excluded by one plane", true, 1);
        const frame = renderer.info.frame;
        renderer.shadowCascades = () => [];
        expect(() => renderer.render(scene, camera)).toThrow("Renderer.shadowCascades");
        renderer.shadowCascades = () => [{ ...saved[0]!, planes: new Float32Array(3) }];
        expect(() => renderer.render(scene, camera)).toThrow("planes");
        expect(renderer.graphicsSnapshot()).toBeNull();
        expect(renderer.info.frame).toBe(frame);
        sun.shadow.splits = [];
        renderer.shadowCascades = () => saved;
        await measure("supplied projection", false, 1);
        // Keep the same six culling planes and move only the projected coverage outside the receiver.
        const moved = { ...saved[0]!, clipFromWorld: saved[0]!.clipFromWorld.slice() };
        moved.clipFromWorld[12] = 4;
        delete moved.rotation;
        renderer.shadowCascades = () => [moved];
        await measure("moved projection", true, 1);
        expect(renderer.graphicsSnapshot()!.shadowMaps[0]!.cascades[0]!.rotationRadians).toBeNull();
        renderer.shadowCascades = null;
        sun.shadow.splits = null;
        await measure("automatic", false, 4);
        renderer.shadowCascades = () => { throw new Error("inactive maps requested"); };
        sun.castShadow = false;
        expect(await sample()).toBeGreaterThan(1);
        writeFile(".nova/shadow-inputs.json", JSON.stringify(rows));
    } finally { renderer.dispose(); }
});

it("shadow inputs > grow packed culling lists without changing the instance layout", async () => {
    const { renderer, sun, camera, scene, caster, sample } = shadowView();
    const batch = new InstancedMesh(caster.geometry, caster.material, 256);
    batch.position.x = 100;
    scene.add(batch);
    try {
        sun.shadow.splits = [2];
        expect(await sample()).toBeGreaterThan(1);
        sun.shadow.splits = [...Array.from({ length: 32 }, (_, i) => (i + 1) / 16), 5];
        expect(await sample()).toBeLessThan(0.01);
        expect(renderer.graphicsSnapshot()!.shadowMaps[0]!.cascades.length).toBe(33);
        renderer.shadowCascades = () => new Array<ShadowCascade>(Math.floor(65535 * 64 / renderer.info.instances));
        expect(() => renderer.render(scene, camera)).toThrow("cull reset");
        renderer.shadowCascades = null;
        sun.shadow.splits = [2];
        expect(await sample()).toBeGreaterThan(1);
    } finally { renderer.dispose(); }
});

(SceneAccel.supported ? it : it.skip)("shadow inputs > full and untraced tables share one fit with different map sizes", async () => {
    const { renderer, sun, caster, receiver, sample } = shadowView();
    try {
        caster.traced = false;
        receiver.material.transparent = true;
        renderer.rayTracedShadows = true;
        let calls = 0;
        renderer.shadowCascades = (view, light, bounds) => {
            calls++;
            const direction = light.getLightDirection();
            const near = fitShadowCascades(view, direction, [2, 5], 64, bounds, 0, 0);
            const far = fitShadowCascades(view, direction, [2, 5], 128, bounds, 0, 0.5);
            return [near[0]!, far[1]!];
        };
        expect(await sample()).toBeLessThan(0.01);
        expect(calls).toBe(1);
        const sets = renderer.graphicsSnapshot()!.shadowMaps;
        expect(sets.map(set => set.role)).toEqual(["untraced", "full"]);
        for (const set of sets) {
            expect(set.depthBytes).toBe(4 * (64 ** 2 + 128 ** 2));
            expect(set.cascades.map(c => [c.size, c.rotationRadians])).toEqual([[64, 0], [128, 0.5]]);
        }
        renderer.shadowCascades = null;
        const direction = sun.getLightDirection.bind(sun);
        let evaluations = 0;
        sun.getLightDirection = out => { evaluations++; return direction(out); };
        expect(await sample()).toBeLessThan(0.01);
        expect(evaluations).toBe(1);
        expect(sets[0]!.cascades.length).toBe(2);
    } finally { renderer.dispose(); }
});
