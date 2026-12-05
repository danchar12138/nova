// The audio scene of example 23, shared by the picture (main.ts) and the tests: a listener at the origin looking down -z, a wall at
// z = -4 from x = -3 to 3, and three looping tones: one to the right in the open, one behind the wall, one far behind the listener.
import { AudioSystem, Physics, type AudioSource, type Vec3 } from "nova";

export interface AudioDemo {
    audio: AudioSystem;
    physics: Physics;
    right: AudioSource;
    behindWall: AudioSource;
    behind: AudioSource;
}

export const RIGHT: Vec3 = [4, 0, 0];
export const BEHIND_WALL: Vec3 = [0, 0, -8];
export const BEHIND: Vec3 = [0, 0, 12];

export function buildDemo(): AudioDemo {
    const physics = new Physics({ autoStep: false });
    physics.addBody({ shape: "box", halfExtents: [3, 2, 0.25], position: [0, 1, -4], motion: "static" });
    const audio = new AudioSystem({ physics, device: false });
    audio.setListener([0, 0, 0], [0, 0, -1], [0, 1, 0]);
    const tone = audio.createTone(440, 4);
    const right = audio.play(tone, { position: RIGHT, loop: true, name: "right", minDistance: 2, maxDistance: 30 });
    const behindWall = audio.play(tone, { position: BEHIND_WALL, loop: true, name: "behind the wall", minDistance: 2, maxDistance: 30 });
    const behind = audio.play(tone, { position: BEHIND, loop: true, name: "behind", minDistance: 2, maxDistance: 30 });
    return { audio, physics, right, behindWall, behind };
}
