import { BoxGeometry, Color, DoubleSide, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, OrthographicCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("reference dispersion > translates an achromatic knife edge through a parallel glass slab", async () => {
    const width = 96, height = 8, scale = 0.001, thickness = 1, ior = 1.5;
    const renderer = new Renderer({ width, height, present: false, upscaler: "off" });
    renderer.mode = "reference"; renderer.caustics.enabled = false;
    const ref = renderer.reference;
    ref.maxBounces = 5; ref.maxRadiance = 0; ref.spp = ref.samplesPerFrame = 64;
    const scene = new Scene(); scene.background = new Color(0, 0, 0);
    const glass = new MeshPhysicalMaterial({ color: 0xffffff, transmission: 1, thickness, ior, roughness: 0, side: DoubleSide });
    const slab = new Mesh(new BoxGeometry(8, 8, thickness), glass);
    const edge = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0xffffff, side: DoubleSide }));
    edge.position.set(2, 0, -2); scene.add(slab, edge);
    const camera = new OrthographicCamera(-width * scale / 2, width * scale / 2, height * scale / 2, -height * scale / 2, 0.001, 20);
    const rows: object[] = [], failures: string[] = [];
    try {
        for (const [angle, dispersion] of [[45, 0], [45, 20 / 60], [45, 1], [45, 2], [-45, 1], [0, 1], [45, 0]] as const) {
            const theta = angle * Math.PI / 180;
            // Lateral displacement measured perpendicular to the outgoing ray, in metres.
            const shift = (n: number) => {
                const inside = Math.asin(Math.sin(theta) / n);
                return thickness * Math.sin(theta - inside) / Math.cos(inside);
            };
            slab.rotation.y = theta;
            camera.position.set(shift(ior), 0, 3);
            glass.dispersion = dispersion; glass.needsUpdate = true;
            renderer.render(scene, camera);
            const { pixels, samples } = await ref.readRadiance();
            const expected: number[] = [], actual: number[] = [], levels: number[] = [];
            for (let c = 0; c < 3; c++) {
                const n = ior + (c - 1) * (ior - 1) * dispersion / 40;
                const predicted = width / 2 + (shift(n) - shift(ior)) / scale;
                const profile = Array.from({ length: width }, (_, x) => {
                    let value = 0;
                    for (let y = 0; y < height; y++) value += pixels[3 * (y * width + x) + c]!;
                    return value / height;
                });
                const level = profile.slice(-16).reduce((a, b) => a + b) / 16;
                const crossing = profile.findIndex(v => v >= level * 0.5);
                const x = crossing - 0.5 + (0.5 * level - profile[crossing - 1]!) / (profile[crossing]! - profile[crossing - 1]!);
                levels.push(level); actual.push(x); expected.push(predicted);
                if (!(samples === 64 && level > 0.77 && level < 1.08 && Math.abs(x - predicted) < 1.5)) failures.push(`${angle}:${dispersion}:${c}`);
            }
            if (angle !== 0 && dispersion > 0 && Math.sign(angle) * (actual[2]! - actual[0]!) < 2) failures.push("band order or separation");
            rows.push({ angle, dispersion, expected, actual, levels, samples });
        }
        writeFile(".nova/dispersion.json", JSON.stringify({ rows, failures }));
        expect(failures).toEqual([]);
    } finally { renderer.dispose(); }
});
