import { AmbientLight, GasSimulation, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Renderer, Scene, type GpuTexture, type PostContext } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("gas transport > parallel and perspective rays integrate optical depth up to the receiver without opacity cutoffs", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = false;
    const scene = new Scene(), perspective = new PerspectiveCamera(0.05, 1, 0.01, 100000);
    const ortho = new OrthographicCamera(-0.5, 1.5, 0.5, -0.5, 0.01, 12);
    const back = new Mesh(new PlaneGeometry(8, 8), new MeshBasicMaterial({ color: 0xffffff }));
    back.position.z = -2; scene.add(back);
    const gas = renderer.effects.add(new GasSimulation({ resolution: 16, size: 2, position: [0, 0, 0] }));
    gas.timeScale = gas.ambientScale = gas.sunScale = 0; gas.steps = 128;
    gas.loadDensity(new Float32Array(16 ** 3).fill(1));
    perspective.position.z = ortho.position.z = 2;
    const rows: object[] = [], failures: string[] = [];
    async function check(label: string, camera: OrthographicCamera | PerspectiveCamera, expected: (x: number) => number) {
        renderer.render(scene, camera);
        const image = await linearSceneRgb(renderer);
        const error = Math.max(...image.map((v, i) => Math.abs(v - expected(Math.floor(i / 3) % 16))));
        rows.push({ label, error, left: image[0], right: image[45], steps: gas.steps });
        if (!(error < 0.0006)) failures.push(label);
    }
    try {
        gas.extinction = 0.5;
        await check("perspective", perspective, () => Math.exp(-1));
        await check("asymmetric", ortho, x => x < 12 ? Math.exp(-1) : 1);
        back.position.z = 0;
        await check("inside", ortho, x => x < 12 ? Math.exp(-0.5) : 1);
        back.position.z = 1.5;
        await check("in front", ortho, () => 1);
        back.rotation.y = Math.PI / 2; back.position.set(-2, 0, 0);
        ortho.position.set(2, 0, 0); ortho.lookAt(0, 0, 0);
        await check("rotated", ortho, x => x < 12 ? Math.exp(-1) : 1);
        back.rotation.y = 0; back.position.set(0, 0, -2);
        gas.extinction = 6;
        await check("deep", perspective, () => Math.exp(-12));
        gas.size = 20000; gas.extinction = 0.00005; perspective.position.z = 11000; back.position.z = -11000;
        back.scale.set(20, 20, 20);
        await check("thin per meter", perspective, () => Math.exp(-1));
        gas.size = 2; gas.extinction = 0.001; gas.steps = 65536;
        perspective.position.z = 2; back.position.z = -2;
        await check("tiny per step", perspective, () => Math.exp(-0.002));
        back.material = new MeshBasicMaterial({ color: 0 });
        gas.smokeColor = [1, 1, 1]; gas.ambientScale = 1;
        scene.add(new AmbientLight(0xffffff, Math.PI * 100));
        await check("thin ambient", perspective, () => 90 * (1 - Math.exp(-0.002)));
        writeFile(".nova/gas136.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});

class FixedStepGas extends GasSimulation {
    override apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        return super.apply({ ...ctx, deltaTime: 1 / 60 }, input);
    }
}

it("gas transport > the ninth source can emit at zero opacity and the segment integral is stable across step counts", async () => {
    const renderer = new Renderer({ width: 8, height: 8, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = false;
    const scene = new Scene(), camera = new OrthographicCamera(-0.2, 0.2, 0.2, -0.2, 0.125, 4);
    camera.position.z = 0.625;
    const back = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0 }));
    back.position.z = -0.5; scene.add(back);
    const gas = renderer.effects.add(new FixedStepGas({ resolution: 16, size: 2, position: [0, 0, 0] }));
    gas.weight = gas.buoyancy = gas.turbulence = gas.cooling = gas.ambientScale = gas.sunScale = 0;
    gas.fireBrightness = 0.1; gas.fireExtinction = 0;
    const rows: object[] = [], failures: string[] = [];
    try {
        for (let i = 0; i < 8; i++) gas.addEmitter({ position: [0, 0, 0], radius: 1, smoke: 0 });
        renderer.render(scene, camera);
        expect(Math.max(...await linearSceneRgb(renderer))).toBe(0);
        // Inside the fully heated interior the ray travels one meter (near plane at +0.5, receiver at -0.5).
        gas.addEmitter({ position: [0, 0, 0], radius: 10000, smoke: 0, temperature: 1 });
        for (const sigma of [0, 1]) {
            gas.fireExtinction = sigma / 1.5;
            const integral = sigma === 0 ? 1 : 1 - Math.exp(-1);
            const expected = [1, 0.82, 0.55].map(c => c * 4.05 * (0.1 + 0.1 * sigma) * integral);
            for (const steps of [1, 64]) {
                gas.steps = steps;
                renderer.render(scene, camera);
                const image = await linearSceneRgb(renderer);
                const error = Math.max(...image.map((v, i) => Math.abs(v - expected[i % 3]!)));
                rows.push({ sigma, steps, expected, actual: image.slice(0, 3), error });
                if (!(error < 0.0006)) failures.push(`${sigma}:${steps}`);
            }
        }
        for (const [property, value] of [["extinction", -1], ["fireExtinction", NaN], ["fuelOpacity", Infinity], ["shadowScale", 1e40]] as const) {
            const saved = gas[property]; gas[property] = value;
            let rejected = false;
            try { renderer.render(scene, camera); }
            catch (error) { rejected = String(error).includes("NV-GPU-0007"); }
            finally { gas[property] = saved; }
            if (!rejected) failures.push(property);
        }
        writeFile(".nova/heat136.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
