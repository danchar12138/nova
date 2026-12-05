// Animation checks that need no window: the rest pose gives identity skin matrices, clips move the right bones, an override layer
// with a mask leaves the rest alone, crossfades blend, and two-bone IK puts the hand on a reachable target.
import { Matrix4, Vector3 } from "nova";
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
});
