// Animation checks that need no window: the rest pose gives identity skin matrices, clips move the right bones, an override layer
// with a mask leaves the rest alone, crossfades blend, and two-bone IK puts the hand on a reachable target.
import { AnimationStateMachine, Animator, auditGeometry, fs, GLTFLoader, Group, Matrix4, PerspectiveCamera, Quaternion, Renderer, Scene, Skeleton, SkinnedMesh, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";
import { loadCharacters } from "../src/scene";

let loaded: ReturnType<typeof loadCharacters> | null = null;
async function setup() {
    loaded ??= loadCharacters(undefined, 1);
    const [hero] = await loaded;
    const anim = hero!.animator;
    return { hero: hero!, anim, at: (node: string) => anim.bonePosition(node) };
}

describe("animation", () => {
    it("the rest pose is the bind pose: skin matrices are identity", async () => {
        const { hero, anim, at } = await setup();
        anim.update(0);
        const skinned: Array<{ skin: { jointCount: number } }> = [];
        hero.scene.traverse((o) => { if ((o as { isSkinnedMesh?: boolean }).isSkinnedMesh) skinned.push(o as never); });
        expect(skinned.length).toBe(1);
        const skin = (skinned[0] as unknown as { skin: never }).skin;
        const m = anim.skinMatrices(skin);
        const identity = new Matrix4().elements;
        for (let j = 0; j < 5; j++) for (let k = 0; k < 16; k++) expect(Math.abs(m[j * 16 + k]! - identity[k]!)).toBeLessThan(1e-4);
    });

    it("walk lifts the hips by 4 cm a quarter into the cycle", async () => {
        const { hero, anim, at } = await setup();
        anim.play("walk");
        anim.update(0);
        expect(Math.abs(at("hips").y - 0.9)).toBeLessThan(1e-4);
        anim.update(0.25);
        expect(Math.abs(at("hips").y - 0.94)).toBeLessThan(1e-3);
    });

    it("an override layer masked to the arm leaves the hips alone", async () => {
        const { hero, anim, at } = await setup();
        anim.play("idle", { fade: 0 });
        anim.update(0);
        const hips = at("hips").clone();
        const handBefore = at("hand").clone();
        anim.setLayer("wave", "wave", { mode: "override", maskRoot: "upperArm" });
        anim.update(0.001);
        expect(at("hips").distanceTo(hips)).toBeLessThan(1e-4);
        expect(at("hand").distanceTo(handBefore)).toBeGreaterThan(0.2);
        anim.clearLayer("wave", 0);
        anim.update(0.01);
    });

    it("a crossfade is halfway between the poses at half the fade time", async () => {
        const { hero, anim, at } = await setup();
        anim.play("idle", { fade: 0 });
        anim.update(0);
        anim.play("walk", { fade: 0.4 });
        anim.update(0.2);
        const hipsY = at("hips").y;
        expect(hipsY).toBeGreaterThan(0.9);
        expect(hipsY).toBeLessThan(0.97);
    });

    it("two-bone IK puts the hand on a reachable target", async () => {
        const { hero, anim, at } = await setup();
        anim.play("idle", { fade: 0 });
        anim.update(1);
        anim.clearLayer("wave", 0);
        const target: [number, number, number] = [0.6, 1.4, 0.2];
        anim.setIk("reach", { root: "upperArm", mid: "foreArm", end: "hand", target, pole: [0.5, 1.6, -1], weight: 1 });
        anim.update(0.001);
        expect(at("hand").distanceTo(new Vector3(...target))).toBeLessThan(0.02);
        anim.setIk("reach", null);
    });

    it("an imported rig blends states, retargets a rotation, and activates its authored corrective", async () => {
        const asset = await new GLTFLoader().loadAsync("assets/character.glb");
        const anim = asset.animator!;
        let move = false;
        let mix = 0.5;
        const graph = new AnimationStateMachine(anim, "idle", {
            idle: { pose: "idle", transitions: [{ to: "move", when: () => move, fade: 0.1 }] },
            move: { pose: { from: "idle", to: "walk", weight: () => mix } },
        });
        graph.update(0);
        move = true;
        graph.update(0.05);
        expect(graph.state).toBe("move");
        graph.update(0.2);
        const blended = anim.bonePosition("hips").y;
        mix = 1;
        graph.update(0);
        expect(anim.bonePosition("hips").y - blended).toBeGreaterThan(0.01);

        const wave = anim.clipByName("wave");
        const target = new Animator(asset.skeleton!);
        target.play(wave.retargetRotations(target.skeleton, { upperArm: "upperArm" }), { time: 0.2 });
        target.update(0);
        const joint = target.skeleton.nodeIndex("upperArm");
        const local = target.readLocal();
        const pose = new Quaternion().fromArray(local, joint * 10 + 3).normalize();
        expect(pose.angleTo(target.skeleton.restRotation("upperArm", new Quaternion()))).toBeGreaterThan(0.1);
        const skins: SkinnedMesh[] = [];
        asset.scene.traverse((object) => { if (object instanceof SkinnedMesh) skins.push(object); });
        const mesh = skins[0]!;
        mesh.animator = target;
        mesh.setPoseCorrectives([{ joint: "upperArm", target: 0, rotation: pose, radius: 0.1 }]);
        expect(mesh.morphWeights[0]!).toBeGreaterThan(0.999);
        target.play(anim.clipByName("idle"), { fade: 0 });
        target.update(0);
        expect(mesh.morphWeights[0]!).toBeLessThan(0.001);
        target.dispose();
    });
});

it("IK anchor > a straight vertical chain can bend even when its pole is on the target axis", () => {
    const joint = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
    const bone = [0, 0.3, 0, 0, 0, 0, 1, 1, 1, 1];
    const rig = new Skeleton(["base", "elbow", "tip"], [-1, 0, 1], [...joint, ...bone, ...bone]);
    const anim = new Animator(rig);
    try {
        const target: [number, number, number] = [0, 0.36, 0];
        anim.setIk("hold", { root: 0, mid: 1, end: 2, target, pole: [0, 1, 0] });
        anim.update(0);
        expect(anim.bonePosition(2).distanceTo(new Vector3(...target))).toBeLessThan(0.001);
    } finally { anim.dispose(); rig.dispose(); }
});

it("IK anchor > imported hand follows an independent rotating handle through clip blending and release", async () => {
    const { scene: root, animator: anim } = (await loadCharacters(undefined, 1))[0]!;
    const stage = new Group(), handle = new Group();
    stage.add(root, handle);
    root.position.set(-0.2, 0.1, 0.1);
    handle.position.set(0.40, 1.5, 0.30);
    const grip = new Vector3(0, 0.06, 0);
    const scene = new Scene(), camera = new PerspectiveCamera(50, 1, 0.01, 20);
    scene.add(stage);
    const skins: SkinnedMesh[] = [];
    root.traverse(node => { if (node instanceof SkinnedMesh) skins.push(node); });
    const mesh = skins[0]!, geo = mesh.deformedGeometry;
    // The authored end of this GLB is a square cap at x=0.85. Its centre coincides with the hand joint at rest.
    const cap: number[] = [], v = geo.source.bakedVertices;
    for (let i = 0; i < v.length; i += 16) if (Math.abs(v[i]! - 0.85) < 1e-5 && v[i+3]! > 0.99) cap.push(i);
    expect(cap.length).toBe(4);
    const renderer = new Renderer({ width: 64, height: 64, present: false, upscaler: "off" });
    const skinErrors: number[] = [];
    let worst = 0, free = 0, samples = 0;
    try {
        // Look down the arm from outside: the winning triangle must belong to the end cap, not the torso behind it.
        renderer.mode = "raster"; renderer.antialiasing = "none";
        anim.update(0);
        camera.position.set(1, 1.7, 0.1); camera.lookAt(0.65, 1.7, 0.1);
        renderer.render(scene, camera);
        const pixel = await renderer.inspectPixel(32, 32);
        const triangle = pixel.triangle as number;
        const capVisible = pixel.objectId === mesh.id && [0,1,2].every(j => cap.includes(geo.source.bakedIndices[triangle * 3 + j]! * 16));
        camera.position.set(1, 1.5, 5); camera.lookAt(1, 1.5, 0);
        anim.play("idle");
        for (let i = 0; i < 90; i++) {
            const phase = i * Math.PI / 24;
            stage.position.set(1, 0.1, Math.sin(phase));
            stage.rotation.y = phase / 5;
            handle.rotation.x = phase;
            root.position.y = 0.1 + Math.sin(phase) * 0.02;
            if (i === 30) anim.play("walk", { fade: 0.2 });
            const goal = root.worldToLocal(handle.localToWorld(grip.clone()));
            const released = i >= 50 && i < 60;
            anim.setIk("hold", released ? null : { root: "upperArm", mid: "foreArm", end: "hand",
                target: [goal.x, goal.y, goal.z], pole: [0.5, 1, -1] });
            anim.update(1 / 60);
            const hand = new Vector3(...anim.socketPosition("hand", root.matrixWorld));
            const expected = new Vector3(0.40, 1.5 + 0.06 * Math.cos(phase), 0.30 + 0.06 * Math.sin(phase));
            const error = stage.worldToLocal(hand).distanceTo(expected);
            if ([0, 35, 49, 55, 60, 89].includes(i)) {
                renderer.render(scene, camera);
                const data = new Float32Array(await geo.deformed!.read());
                const centre = new Vector3();
                for (const j of cap) centre.add(new Vector3().fromArray(data, j));
                const actual = stage.worldToLocal(mesh.localToWorld(centre.multiplyScalar(1 / cap.length)));
                if (released) expect(actual.distanceTo(expected)).toBeGreaterThan(0.05);
                else skinErrors.push(actual.distanceTo(expected));
            }
            if (released) free = Math.max(free, error);
            else { worst = Math.max(worst, error); samples++; }
        }
        fs.writeFile(".nova/ik-anchor.json", JSON.stringify({ worst, free, samples, skinErrors, capVisible, triangle, audit: auditGeometry(geo) }));
        expect(capVisible).toBe(true);
        expect(auditGeometry(geo).issues.opposedNormals).toBe(undefined);
        expect(skinErrors.length).toBe(5);
        expect(Math.max(...skinErrors)).toBeLessThan(0.001);
        expect(samples).toBe(80);
        expect(free).toBeGreaterThan(0.05);
        expect(worst).toBeLessThan(0.001);
    } finally { renderer.dispose(); geo.dispose(); anim.dispose(); }
});
