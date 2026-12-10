// Animation checks that need no window: the rest pose gives identity skin matrices, clips move the right bones, an override layer
// with a mask leaves the rest alone, crossfades blend, and two-bone IK puts the hand on a reachable target.
import { AnimationStateMachine, Animator, GLTFLoader, Matrix4, Quaternion, SkinnedMesh, Vector3 } from "nova";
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
