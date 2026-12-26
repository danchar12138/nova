import { BoxGeometry, CircleGeometry, Color, DoubleSide, FogVolume, LeafMaterial, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { expect, it } from "nova/test";

function half(bits: number): number {
    const e = (bits >> 10) & 31, f = (bits & 1023) / 1024;
    return e === 31 ? Number.NaN : (bits & 32768 ? -1 : 1) * (e ? (1 + f) * 2 ** (e - 15) : f * 2 ** -14);
}

it("reference combined leaf water and fog > captures every linear pixel and independent sample ranges", async () => {
    const size = 32;
    const scene = new Scene();
    scene.background = new Color(0x000000);
    const renderer = new Renderer({ width: size, height: size, present: false });
    renderer.mode = "reference";
    renderer.caustics.enabled = false;
    renderer.reference.maxRadiance = 0;
    renderer.reference.maxBounces = 8;
    const leaf = new Mesh(new CircleGeometry(0.04, 32), new LeafMaterial({ color: new Color(0.12, 0.32, 0.16),
        diffuseTransmittance: new Color(0.03, 0.24, 0.10) }));
    leaf.scale.y = 0.5;
    const body = new Mesh(new BoxGeometry(0.14, 0.3, 0.15), new MeshPhysicalMaterial({ color: 0xffffff,
        side: DoubleSide, roughness: 0, transmission: 1, ior: 1.333,
        attenuationColor: new Color(0.25, 0.65, 0.80), attenuationDistance: 1 }));
    body.position.set(0.04, 0, -0.175);
    const opaque = new Mesh(body.geometry, new MeshBasicMaterial({ color: 0x000000 }));
    opaque.position.copy(body.position);
    const panel = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ color: new Color(1, 0.8, 0.6) }));
    panel.position.z = -0.4;
    scene.add(leaf, body, panel);
    renderer.fog.enabled = true;
    renderer.fog.density = 0;
    renderer.fog.anisotropy = 0.3;
    renderer.fog.add(new FogVolume({ position: [0, 0, 0.18], size: [0.4, 0.4, 0.12], edge: 0,
        density: 1.3, color: [0.5, 0.7, 0.9] }));
    renderer.reference.fog = renderer.fog;
    const camera = new PerspectiveCamera(30, 1, 0.001, 10);
    const capture = async (view: string, state: string, spp: number, offset: number) => {
        renderer.reference.spp = renderer.reference.samplesPerFrame = spp;
        renderer.reference.sampleOffset = offset;
        renderer.render(scene, camera);
        expect(renderer.reference.samples).toBe(spp);
        const shot = await renderer.sceneColor.read();
        expect(shot.format).toBe("RGBA16_FLOAT");
        const data = new DataView(shot.data), pixels: number[] = [];
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
            const value = half(data.getUint16(y * shot.rowPitch + x * 8 + c * 2, true));
            if (!Number.isFinite(value) || value < 0) throw new Error(JSON.stringify({ view, state, x, y, c, value }));
            pixels.push(value);
        }
        console.log(JSON.stringify({ name: "combined leaf water fog image", view, state, width: size, height: size, spp, offset, pixels }));
        return pixels;
    };
    try {
        for (const view of ["front", "oblique"]) {
            camera.position.set(view === "front" ? 0 : 0.14, view === "front" ? 0 : 0.04, 0.4);
            camera.lookAt(0, 0, -0.04);
            await capture(view, "coarse", 8192, 1572864);
            const image = await capture(view, "full", 131072, 1581056);
            const independent = await capture(view, "independent", 131072, 1712128);
            expect(Math.max(...image.map((value, i) => Math.abs(value - independent[i]!)))).toBeLessThan(0.006);
            renderer.reference.fog = null;
            await capture(view, "noFog", 131072, 1843200);
            renderer.reference.fog = renderer.fog;
            scene.remove(body);
            const noWater = await capture(view, "noWater", 131072, 1974272);
            expect(Math.max(...image.map((value, i) => Math.abs(value - noWater[i]!)))).toBeGreaterThan(0.05);
            scene.add(opaque);
            const blocked = await capture(view, "opaque", 131072, 2105344);
            expect(Math.max(...image.map((value, i) => value - blocked[i]!))).toBeGreaterThan(0.4);
            scene.remove(opaque);
            scene.add(body);
        }
    } finally {
        renderer.dispose();
    }
});
