// Example 45: procedural audio. A bell is synthesized from a graph of oscillators and envelopes (no sound file), then heard in two rooms: the room impulse
// response comes from rays bounced off the physics geometry (ray traced acoustics), and the bell is convolved with it. The small stone room rings longer than
// the large absorbing hall; the picture shows the envelope of the dry bell (top row) and of the bell in each room (middle and bottom rows), and the reverb time
// of each room is logged. With a sound card the three sounds are played one after the other.
import {
    AmbientLight, AudioSystem, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Physics, Renderer, Scene, convolve, onFrame,
    roomImpulse, rt60, synthPresets, time,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const camera = new PerspectiveCamera(40, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 0, 16);
camera.lookAt(0, 0, 0);
scene.add(new DirectionalLight(0xffffff, 2.5), new AmbientLight(0xffffff, 0.6));

const dry = synthPresets.bell();
const sampleRate = 48000;

/** Measures a rectangular room: static walls, the bell at one end and the listener at the other. */
function hear(size: [number, number, number], absorption: number): { wet: Float32Array; reverb: number } {
    const physics = new Physics({ gravity: [0, 0, 0], autoStep: false });
    const [w, h, d] = size, t = 0.3;
    for (const [hx, hy, hz, px, py, pz] of [[w / 2, t, d / 2, 0, -t, 0], [w / 2, t, d / 2, 0, h + t, 0], [t, h / 2, d / 2, -w / 2 - t, h / 2, 0], [t, h / 2, d / 2, w / 2 + t, h / 2, 0],
        [w / 2, h / 2, t, 0, h / 2, -d / 2 - t], [w / 2, h / 2, t, 0, h / 2, d / 2 + t]] as const) {
        physics.addBody({ shape: "box", halfExtents: [hx, hy, hz], motion: "static", position: [px, py, pz] });
    }
    const ir = roomImpulse(physics, [-w * 0.3, 1.5, 0], [w * 0.3, 1.6, d * 0.2], { absorption, seconds: 3, sampleRate, rays: 6000 });
    const reverb = rt60(ir, sampleRate);
    const wet = convolve(dry, ir);
    physics.dispose();
    return { wet, reverb };
}
const stone = hear([6, 3, 5], 0.08);
const hall = hear([30, 10, 18], 0.35);
console.log(`bell ${(dry.length / sampleRate).toFixed(2)} s; reverb time stone room ${stone.reverb.toFixed(2)} s, hall ${hall.reverb.toFixed(2)} s`);

/** One row of bars: the peak of each slice of the first 3.6 seconds of the signal on a logarithmic height. */
function row(samples: Float32Array, y: number, color: number): void {
    const bars = 64, slice = Math.floor((3.6 * sampleRate) / bars);
    const material = new MeshStandardMaterial({ color, roughness: 0.5 });
    for (let i = 0; i < bars; i++) {
        let peak = 0;
        for (let k = i * slice; k < (i + 1) * slice; k++) peak = Math.max(peak, Math.abs(samples[k] ?? 0));
        const height = Math.max(0.03, Math.log10(1 + 99 * Math.min(1, peak)) / 2 * 2.2);
        const bar = new Mesh(new BoxGeometry(0.17, height, 0.17), material);
        bar.position.set(-6.4 + i * 0.2, y + height / 2, 0);
        scene.add(bar);
    }
}
const normalize = (x: Float32Array): Float32Array => { let m = 1e-9; for (const v of x) m = Math.max(m, Math.abs(v)); return x.map((v) => v / m); };
row(dry, 2.6, 0xe8c35a);
row(normalize(stone.wet), -0.3, 0x6aa0d8);
row(normalize(hall.wet), -3.2, 0x8fd88f);

const audio = new AudioSystem();
const sounds = [dry, stone.wet, hall.wet].map((s, i) => audio.createSound(normalize(s).map((v) => v * 0.6), sampleRate, 1, ["dry", "stone", "hall"][i]!));
let played = 0;
onFrame(() => {
    audio.update();
    const next = Math.floor(time.elapsed / 4);
    if (next >= played && played < sounds.length) audio.play(sounds[played++]!);
    renderer.render(scene, camera);
});
(globalThis as any).renderer = renderer;
(globalThis as any).reverb = { stone: stone.reverb, hall: hall.reverb };
