import { BufferAttribute, BufferGeometry, GasSimulation, GpuTexture, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, type PostContext } from "nova";
import { writeFile } from "nova/fs";
import { GpuSceneResources } from "nova/render/gpuscene";
import { floatToHalf } from "nova/render/post/grading";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

// Generate inputs from adjacent representable values, independently of the packer under test.
function positive(bits: number): number {
    const exponent = bits >>> 10;
    return exponent ? (1024 + bits % 1024) * 2 ** (exponent - 25) : bits * 2 ** -24;
}

it("half uploads > rounds every finite value and midpoint consistently in LUTs and vertex colors", async () => {
    const values: number[] = [], words: number[] = [];
    for (const sign of [0,0x8000]) for (let i = 0; i <= 0x7bff; i++) {
        const x = positive(i), multiplier = sign ? -1 : 1;
        values.push(x * multiplier); words.push(sign + i);
        if (i < 0x7bff) {
            values.push((x + positive(i+1)) * 0.5 * multiplier); words.push(sign + i + i%2);
        }
    }
    values.push(65520,-65520,100000,-100000,1,1); words.push(0x7bff,0xfbff,0x7bff,0xfbff,0x3c00,0x3c00);
    const data = Float32Array.from(values), packed = new Uint16Array(data.length);
    floatToHalf(data,packed);
    const resources = new GpuSceneResources(), geometry = new BufferGeometry();
    geometry.setAttribute("position",new BufferAttribute(new Float32Array(data.length / 4 * 3),3));
    geometry.setAttribute("color",new BufferAttribute(data,4));
    geometry.setIndex([0,1,2]); // Read back all packed vertices independently of the triangle list.
    try {
        const vertex = new Uint16Array(await resources.getGeometry(geometry).vertices.read());
        let lutErrors = 0, vertexErrors = 0;
        for (let i = 0; i < words.length; i++) {
            if (packed[i] !== words[i]) lutErrors++;
            if (vertex[(i >>> 2)*32 + 28 + i%4] !== words[i]) vertexErrors++;
        }
        writeFile(".nova/half129.json",JSON.stringify({ count: words.length, lutErrors, vertexErrors }));
        expect([lutErrors,vertexErrors]).toEqual([0,0]);
    } finally { resources.dispose(); }
});

// Fixed physical time, not a dependency on the wall-clock speed of a test machine.
class ProbeGas extends GasSimulation {
    override apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        return super.apply({ ...ctx, deltaTime: 1/60 },input);
    }
}

it("half uploads > a loaded volume keeps its density through the first simulation step and resume", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(0.01,1,0.01,10);
    camera.position.z = 2;
    const back = new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({ color: 0xffffff }));
    back.position.z = -2; scene.add(back);
    const renderer = new Renderer({ width: 8, height: 8, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.autoExposure = false; renderer.antialiasing = "none";
    renderer.gi.enabled = renderer.ao.enabled = false;
    const gas = renderer.effects.add(new ProbeGas({ resolution: 16, size: 2, position: [0,0,0] }));
    gas.weight = gas.buoyancy = gas.turbulence = gas.dissipation = gas.ambientScale = gas.sunScale = 0;
    gas.steps = 64; gas.extinction = 1;
    const rows: object[] = [], failures: string[] = [];
    const load = (density: number) => {
        // A one-meter slab, away from the open simulation boundaries. No illumination, motion or loss.
        const data = new Float32Array(16 ** 3); data.fill(density,4*256,12*256); gas.loadDensity(data);
    };
    async function check(label: string, timeScale: number, opticalDepth: number) {
        gas.timeScale = timeScale;
        renderer.render(scene,camera);
        const image = await linearSceneRgb(renderer), expected = Math.exp(-opticalDepth);
        const error = Math.max(...image.map(x => Math.abs(x-expected)));
        rows.push({ label, expected, actual: image[0], error });
        if (!(error <= 0.001)) failures.push(label);
        writeFile(".nova/gas129.json",JSON.stringify({ rows, failures }));
    }
    try {
        load(1); await check("static",0,1);
        for (const invalid of [-1,NaN,Infinity,65505]) {
            const bad = new Float32Array(16 ** 3); bad[bad.length-1] = invalid;
            let rejected = false;
            try { gas.loadDensity(bad); } catch (err) { rejected = String(err).includes("NV-GPU-0007"); }
            expect(rejected).toBe(true);
        }
        await check("invalid leaves previous density",0,1);
        await check("first step",1,1); await check("pause",0,1);
        load(0.5); await check("replace",0,0.5); await check("resume",1,0.5);
        load(2 ** -16); gas.extinction = 65536; await check("low density",0,1);
        gas.dispose(); gas.extinction = 1; await check("empty reuse",0,0);
        load(0.25); await check("direct start",1,0.25);
        gas.dispose(); gas.iterations = 1;
        await check("fresh simulation",1,0);
        gas.addEmitter({position:[0,0,0],radius:0.6,smoke:120});
        renderer.render(scene,camera);
        const emitted = await linearSceneRgb(renderer);
        expect(Math.max(...emitted) < 0.9 && Math.min(...emitted) > 0).toBe(true);
        gas.dispose(); gas.dispose();
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});

it("half uploads > records static texture use and upload submission time without a frame target", () => {
    const n = 64, gas = new GasSimulation({ resolution: n }); gas.timeScale = 0;
    const density = new Float32Array(n ** 3).fill(0.375), ms: number[] = [], volumes = new Set<GpuTexture>();
    try {
        for (let i = 0; i < 6; i++) {
            const start = performance.now(); gas.loadDensity(density); ms.push(performance.now() - start);
        }
        const seen = new Set<object>();
        function visit(o: unknown): void {
            if (!o || typeof o !== "object" || seen.has(o) || ArrayBuffer.isView(o)) return;
            seen.add(o);
            if (o instanceof GpuTexture) { if (o.width === n && o.height === n) volumes.add(o); return; }
            for (const item of Object.values(o)) visit(item);
        }
        visit(gas);
    } finally { gas.dispose(); }
    const retained = [...volumes].filter(t => !t.disposed).length;
    writeFile(".nova/cost129.json", JSON.stringify({ n, ms, volumes: volumes.size, retained }));
    expect([volumes.size, retained]).toEqual([1,0]);
});

it("half uploads > rejects unsupported gas resolutions instead of changing the requested grid", () => {
    const silent: string[] = [];
    for (const resolution of [0,15,16.5,161,NaN,Infinity]) {
        try { const gas = new GasSimulation({resolution}); silent.push(`${resolution}:${gas.resolution}`); gas.dispose(); }
        catch (err) { if (!String(err).includes("NV-GPU-0007")) throw err; }
    }
    for (const resolution of [16,17,96,160]) expect(new GasSimulation({ resolution }).resolution).toBe(resolution);
    expect(new GasSimulation().resolution).toBe(96);
    writeFile(".nova/volume129.json",JSON.stringify({ silent }));
    expect(silent).toEqual([]);
});
