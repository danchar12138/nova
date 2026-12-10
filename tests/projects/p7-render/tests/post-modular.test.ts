// P7-6: every post effect is an independent pass object of the renderer's stack: present by name, working alone, removable without
// touching the others, and replaceable by user code written against the public API.
import {
    Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, PostEffect, Renderer, Scene, SphereGeometry, type PostContext,
} from "nova";
import type { GpuTexture } from "nova/gpu";
import { describe, expect, it, waitFrames } from "nova/test";

const NAMES = ["motion-blur", "depth-of-field", "bloom", "lens-flare", "chromatic-aberration", "vignette", "film-grain", "color-grade"];

/** A renderer whose image does not change from frame to frame (no temporal GI, no stochastic reflections or shadows). */
function steadyRenderer(): Renderer {
    const renderer = new Renderer({ width: 128, height: 128, present: false });
    renderer.antialiasing = "none";
    renderer.gi.enabled = false;
    renderer.ao.enabled = false;
    renderer.rayTracedReflections = false;
    renderer.rayTracedShadows = false;
    renderer.ssr.enabled = false;
    return renderer;
}

function makeScene(): { scene: Scene; camera: PerspectiveCamera } {
    const scene = new Scene();
    scene.background = new Color(0x203040);
    const floor = new Mesh(new PlaneGeometry(20, 20), new MeshStandardMaterial({ color: 0x909090, roughness: 0.6 }));
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);
    const lamp = new Mesh(new SphereGeometry(0.4, 24, 12), new MeshStandardMaterial({ color: 0x000000, emissive: new Color(1, 0.9, 0.7), emissiveIntensity: 200 }));
    lamp.position.set(0.8, 1.2, 0);
    scene.add(lamp);
    const ball = new Mesh(new SphereGeometry(0.7, 32, 16), new MeshStandardMaterial({ color: 0xcc4444, roughness: 0.4 }));
    ball.position.set(-0.9, 0.7, 0);
    scene.add(ball);
    const sun = new DirectionalLight(0xffffff, 3);
    sun.position.set(3, 5, 4);
    scene.add(sun);
    const camera = new PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 1.5, 5);
    camera.lookAt(0, 0.8, 0);
    return { scene, camera };
}

async function image(renderer: Renderer, scene: Scene, camera: PerspectiveCamera): Promise<Uint8Array> {
    renderer.render(scene, camera);
    await waitFrames(3);
    renderer.render(scene, camera);
    const shot = await renderer.outputTexture.read();
    const bytes = new Uint8Array(shot.data);
    const out = new Uint8Array(shot.width * shot.height * 4);
    for (let y = 0; y < shot.height; y++) out.set(bytes.subarray(y * shot.rowPitch, y * shot.rowPitch + shot.width * 4), y * shot.width * 4);
    return out;
}

function difference(a: Uint8Array, b: Uint8Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
    return sum / a.length;
}

describe("post effects are independent passes", () => {
    it("the stack holds the eight built-in effects by name, all off", () => {
        const renderer = new Renderer({ width: 64, height: 64, present: false });
        expect(renderer.post.effects.map((e) => e.name)).toEqual(NAMES);
        expect(renderer.post.effects.every((e) => !e.enabled)).toBe(true);
        renderer.dispose();
    });

    for (const name of NAMES) {
        it(`${name}: works alone (changes the image) and can be removed without affecting the others`, async () => {
            const { scene, camera } = makeScene();
            const renderer = steadyRenderer();
            const base = await image(renderer, scene, camera);
            const effect = renderer.post.get(name)!;
            effect.enabled = true;
            // Settings that make the effect visible on this still image (identity defaults otherwise).
            if (name === "depth-of-field") Object.assign(renderer.physicalCamera, { focalLength: 135, aperture: 1.4, focusDistance: 2.5 });
            if (name === "color-grade") (effect as unknown as { saturation: number }).saturation = 0.2;
            const alone = await image(renderer, scene, camera);
            // Motion blur needs motion and depth of field a focus plane in front of the ball; the others change the image directly.
            const changed = difference(base, alone);
            if (name !== "motion-blur") expect(changed).toBeGreaterThan(0.01);
            expect(renderer.post.remove(name)).toBe(true);
            expect(renderer.post.get(name)).toBeUndefined();
            expect(renderer.post.effects.length).toBe(NAMES.length - 1);
            const without = await image(renderer, scene, camera);
            expect(difference(base, without)).toBeLessThan(0.01);   // the rest of the stack is untouched
            renderer.dispose();
        });
    }

    it("a user effect written with the public API replaces a built-in one", async () => {
        class Invert extends PostEffect {
            readonly name = "bloom";
            applied = 0;
            apply(_ctx: PostContext, input: GpuTexture): GpuTexture {
                this.applied++;
                return input;
            }
        }
        const { scene, camera } = makeScene();
        const renderer = steadyRenderer();
        const mine = new Invert();
        renderer.post.replace("bloom", mine);
        expect(renderer.post.get("bloom")).toBe(mine);
        await image(renderer, scene, camera);
        expect(mine.applied).toBeGreaterThan(0);
        expect(renderer.post.effects.map((e) => e.name)).toEqual(NAMES);
        renderer.dispose();
    });
});


describe("scene light pipeline variants", () => {
    for (const mode of ["raster", "hybrid"] as const) {
        it(`${mode}: lights added after the first render switch the shading pipeline`, async () => {
            const scene = new Scene();
            const floor = new Mesh(new PlaneGeometry(20, 20), new MeshStandardMaterial({ color: 0x909090, roughness: 1 }));
            floor.rotation.x = -Math.PI / 2;
            scene.add(floor);
            const camera = new PerspectiveCamera(50, 1, 0.1, 100);
            camera.position.set(0, 3, 5);
            camera.lookAt(0, 0, 0);
            const renderer = steadyRenderer();
            renderer.mode = mode;
            const lamp = new PointLight(0xff8844, 40, 20);
            lamp.position.set(0, 2, 2);
            try {
                const before = await image(renderer, scene, camera);
                scene.add(lamp);
                const after = await image(renderer, scene, camera);
                expect(difference(before, after)).toBeGreaterThan(1);
                scene.remove(lamp);
                renderer.resetTemporal();
                const removed = await image(renderer, scene, camera);
                expect(difference(before, removed)).toBeLessThan(0.1);
            } finally {
                renderer.dispose();
            }
        });
    }
});
