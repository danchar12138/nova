// Example 21: four copies of one skinned character (tools/gen_test_character.py) show what the animation system does:
// idle, walk, a wave on top of idle (masked override layer), and a crossfade between idle and walk with a morph target ("puff") and IK.
import { GLTFLoader, type Animator, type Group, type Scene } from "nova";

export interface Character { scene: Group; animator: Animator }

/** Loads the character `count` times (each with its own animator); they stand in a row, 1.6 m apart, centred on x = 0. */
export async function loadCharacters(scene: Scene | undefined, count = 4): Promise<Character[]> {
    const gltf = await new GLTFLoader().loadAsync("assets/character.glb");
    const out: Character[] = [];
    for (let i = 0; i < count; i++) {
        const copy = i === 0 ? { scene: gltf.scene, animator: gltf.animator! } : (gltf.instantiate() as { scene: Group; animator: Animator });
        copy.scene.position.x = (i - (count - 1) / 2) * 1.6;
        scene?.add(copy.scene);
        out.push(copy as Character);
    }
    return out;
}
