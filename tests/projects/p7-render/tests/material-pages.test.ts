import { Color, DataTexture, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, VirtualTexture, createComputePipeline } from "nova";
import { expect, it } from "nova/test";

it("material pages > resolves and requests an independent virtual metalness map using its own UVs", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false }); renderer.antialiasing = "none";
    const system = renderer.generatedVirtualTextures, levels: string[] = [];
    const generator = createComputePipeline({ file: "material-page.slang", entry: "main" });
    const metal = new VirtualTexture(null, 0, 256, 256, 0, 2, {
        tail: () => new Uint8Array(21844),
        generate: (level, x, y, pool, tx, ty) => {
            levels.push(`${level}/${x}/${y}`);
            generator.dispatchThreads({ pool: pool.uav, tile: [tx, ty], metalness: level === 0 ? 1 : 0 }, [144, 144]);
        },
    });
    metal.repeat = [0.125, 0.125]; metal.offset = [0.75, 0.125];
    const rough = new DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1);
    const m = new MeshPhysicalMaterial({ color: new Color(0.7, 0.5, 0.3), roughness: 0.5, metalness: 1, metalnessMap: metal, roughnessMap: rough });
    const camera = new PerspectiveCamera(1, 1, 0.0001, 100); camera.position.z = 0.25;
    const scene = new Scene(), plane = new Mesh(new PlaneGeometry(2, 2), m), light = new PointLight(0xffffff, 4 * Math.PI, 0);
    light.position.z = 2; scene.add(plane, light);
    const sample = async () => {
        renderer.render(scene, camera); const image = await renderer.sceneColor.read();
        return new DataView(image.data).getUint16(image.rowPitch * 8 + 64, true);
    };
    try {
        const before = await sample();
        for (let frame = 0; frame < 16 && !levels.includes("0/1/0"); frame++) await sample();
        const after = await sample();
        expect(levels.includes("1/0/0")).toBe(true); expect(levels.includes("0/1/0")).toBe(true);
        expect(levels.some(page => page.startsWith("0/") && page !== "0/1/0")).toBe(false);
        const full = new DataTexture(new Uint8Array([0, 255, 255, 255]), 1, 1);
        m.roughnessMap = m.metalnessMap = full; m.needsUpdate = true;
        expect(after).toBe(await sample()); expect(before === after).toBe(false);
    } finally { renderer.dispose(); system.dispose(); generator.dispose(); }
});
