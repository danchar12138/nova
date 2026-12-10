// Benchmark B6 (PLAN section 11.1): characters. Five hero characters (strand hair, skin with subsurface scattering, eyes, face rig, cloth, motion matching)
// and 50 crowd characters (one cheap skinned mesh each) on a plaza, in hybrid mode.
//   nova bench bench/scenes/b6-characters runs=3 frames=600 windowed=1 mode=hybrid upscaler=dlss quality=quality   (target: >= 60 fps at 1440p DLSS quality)
//
// Everything is generated from code (nova/character) and deterministic. The heroes walk circles by motion matching; the crowd plays the walk and idle clips
// at different phases. A fixed camera looks at the heroes from 4 m with the crowd behind them.
import {
    AmbientLight, BoxGeometry, CharacterController, ClothMaterial, Color, DirectionalLight, FaceRig, Hair, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene,
    SkinMaterial, createCape, createHumanoid, createSkyTexture, humanoidMotionDatabase, onFrame,
} from "nova";
import type { Humanoid } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [-0.4, 0.6, 0.5] });
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(32, renderer.width / renderer.height, 0.1, 200);
camera.position.set(0, 1.5, 7);
camera.lookAt(0, 1.0, 0);
const sun = new DirectionalLight(0xfff2e0, 3.5);
sun.position.set(-5, 9, 6);
sun.castShadow = true;
scene.add(sun, new AmbientLight(0xffffff, 0.15));
const floor = new Mesh(new BoxGeometry(80, 0.2, 80), new MeshStandardMaterial({ color: 0x7a7a72, roughness: 0.85 }));
floor.position.y = -0.1;
floor.receiveShadow = true;
scene.add(floor);

const HAIR = [0x4a2f1c, 0x1c1410, 0xb88a4a, 0x7a2f1c, 0x888888];
const SHIRT = [0x2d4f8f, 0x8f2d2d, 0x2d8f5a, 0x8f7a2d, 0x5a2d8f];
const heroes: Array<{ h: Humanoid; ctl: CharacterController; hair: Hair; face: FaceRig; r: number; x: number }> = [];
for (let i = 0; i < 5; i++) {
    const h = createHumanoid({ skin: new SkinMaterial(), shirt: new ClothMaterial({ baseColor: new Color(SHIRT[i]!) }), irisColor: [0x4a7a9a, 0x5a4a2a, 0x3a6a3a, 0x6a4a2a, 0x4a5a8a][i]! });
    scene.add(h.root);
    const db = humanoidMotionDatabase(h);
    const x = (i - 2) * 1.6;
    const ctl = new CharacterController(h, db, { position: [x, 0], heading: 0 });
    const hair = new Hair(h, { style: i % 2 === 0 ? "bob" : "short", color: HAIR[i]!, seed: 7 + i });
    const face = new FaceRig(h);
    face.setExpression(i % 2 === 0 ? "happy" : "neutral", 0.5);
    if (i === 0 || i === 3) { const cape = createCape(h); scene.add(cape.mesh); (h as unknown as { cape: typeof cape }).cape = cape; }
    heroes.push({ h, ctl, hair, face, r: 0.5 + 0.1 * i, x });
}

const crowd = new Map<string, { source: Humanoid; interval: number; phase: number; elapsed: number }>();
for (let i = 0; i < 50; i++) {
    const col = i % 10, row = Math.floor(i / 10);
    const clip = i % 3 === 0 ? "idle" : i % 3 === 1 ? "walk" : "walk_slow";
    const interval = row < 2 ? 1 : 2;
    const phase = i % 2;
    const pose = Math.floor(((i * 0.37) % 1) * 3);
    const key = `${clip}/${interval}/${phase}/${pose}`;
    const group = crowd.get(key);
    const h = createHumanoid({ crowd: true, ...(group ? { poseSource: group.source } : {}) });
    if (!group) {
        h.animator.play(clip, { time: (pose + 0.5) / 3 });
        h.animator.update(0);
        crowd.set(key, { source: h, interval, phase, elapsed: 0 });
    }
    h.root.position.set((col - 4.5) * 1.4, 0, -3 - row * 1.5);
    h.root.rotation.y = ((i * 37) % 11) * 0.1 - 0.5;
    scene.add(h.root);
    for (const m of h.meshes) { m.updateInterval = 2; m.updatePhase = phase; }
}

let t = 0;
let frame = 0;
onFrame(() => {
    const dt = 1 / 60;
    t += dt;
    for (const [i, hero] of heroes.entries()) {
        const a = t * (0.6 + 0.1 * i) + i;
        const moving = (t + i) % 9 < 7;
        hero.ctl.setInput(moving ? [Math.sin(a) * 1.4, Math.cos(a) * 1.4] : [0, 0]);
        hero.ctl.update(dt);
        hero.face.update(dt);
        hero.hair.update(dt, camera);
        (hero.h as unknown as { cape?: { update(dt: number): void } }).cape?.update(dt);
    }
    frame++;
    for (const group of crowd.values()) {
        group.elapsed += dt;
        if ((frame + group.phase) % group.interval !== 0) continue;
        group.source.animator.update(group.elapsed);
        group.elapsed = 0;
    }
    renderer.render(scene, camera);
});
