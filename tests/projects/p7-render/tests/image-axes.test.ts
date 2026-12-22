import { BakedGeometry, DoubleSide, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, TextureLoader } from "nova";
import { expect, it } from "nova/test";
import { writeFile } from "nova/fs";
import { linearSceneRgb } from "./linear-scene-rgb";

// Uncompressed TGA, top-left origin, BGR bytes: red/green above blue/white.
function corners() {
    const path = ".nova/corners.tga";
    writeFile(path, new Uint8Array([0,0,2,0,0,0,0,0,0,0,0,0,2,0,2,0,24,32, 0,0,255, 0,255,0, 255,0,0, 255,255,255]));
    const map = new TextureLoader().load(path);
    map.minFilter = map.magFilter = "nearest";
    map.generateMipmaps = false;
    return map;
}

it("image axes > player views on opposite sides agree with decoded image corners across render paths", async () => {
    const camera = new PerspectiveCamera(45, 1, 0.1, 10), scene = new Scene(), map = corners();
    const panel = new Mesh(PlaneGeometry.image(2, 2), new MeshBasicMaterial({ map, side: DoubleSide }));
    scene.add(panel);
    const report: object[] = [];
    for (const mode of ["raster", "hybrid", "pt", "reference"] as const) {
        const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
        try {
            renderer.mode = mode; renderer.autoExposure = false; renderer.antialiasing = "none";
            renderer.reference.spp = renderer.reference.samplesPerFrame = 1; renderer.reference.maxBounces = 0;
            for (const side of [-1, 1]) {
                panel.position.x = side * 2; panel.rotation.y = -side * Math.PI / 2;
                camera.rotation.y = -side * Math.PI / 2;
                renderer.render(scene, camera);
                const axes = renderer.imageAxes(panel, 1)!;
                const rgb = await linearSceneRgb(renderer);
                const sample = (x: number, y: number) => {
                    const start = (32 * y + x) * 3;
                    return rgb.slice(start, start + 3).map(value => Math.round(value));
                };
                const colors = [sample(8,8), sample(24,8), sample(8,24), sample(24,24)];
                report.push({mode, side, axes, colors});
                writeFile(".nova/image-axes.json", JSON.stringify(report));
                expect(axes.u.x).toBeCloseTo(1, 5); expect(axes.v.y).toBeCloseTo(1, 5);
                expect(axes.mirrored).toBe(false);
                expect(colors).toEqual([[1,0,0],[0,1,0],[0,0,1],[1,1,1]]);
            }
        } finally { renderer.dispose(); }
    }
});

it("image axes > distinguishes vertical inversion, back-side reflection, both axes and rotated UV1", async () => {
    const renderer = new Renderer({width:32, height:32, present:false, upscaler:"off"});
    try {
        const scene = new Scene(), camera = new PerspectiveCamera(45, 1), map = corners();
        camera.position.z = 2;
        const original = new PlaneGeometry(2,2), corrected = PlaneGeometry.image(2,2);
        const mat = new MeshBasicMaterial({map, side:DoubleSide}), panel = new Mesh(original, mat);
        scene.add(panel);
        expect(renderer.imageAxes(panel)).toBe(null);
        expect(original.getAttribute("tangent")!.array[3]).toBe(1);
        expect(corrected.getAttribute("tangent")!.array[3]).toBe(-1);
        renderer.mode = "raster"; renderer.antialiasing = "none";
        const check = async (x: number, y: number, topLeft: number[]) => {
            mat.needsUpdate = true;
            renderer.render(scene, camera);
            const axes = renderer.imageAxes(panel)!;
            expect(axes.u.x).toBeCloseTo(x, 5); expect(axes.v.y).toBeCloseTo(y, 5);
            expect(axes.mirrored).toBe(x * y < 0);
            const rgb = await linearSceneRgb(renderer), first = 3 * (8 * 32 + 8);
            expect(rgb.slice(first, first + 3).map(v => Math.round(v))).toEqual(topLeft);
            const meshes = renderer.sceneSnapshot().meshes as { imageAxes: unknown }[];
            expect(meshes[0]!.imageAxes).toEqual(axes);
        };
        await check(1,-1,[0,0,1]);
        map.repeat[0] = -1; map.offset[0] = 1;
        await check(-1,-1,[1,1,1]);
        map.repeat[0] = 1; map.offset[0] = 0;
        panel.geometry = corrected; panel.rotation.y = Math.PI;
        await check(-1,1,[0,1,0]);
        panel.rotation.y = 0;
        original.setAttribute("uv1", corrected.getAttribute("uv")!);
        panel.geometry = original.toNonIndexed(); map.channel = 1;
        await check(1,1,[1,0,0]);
        map.rotation = Math.PI / 2; map.offset[0] = 1; mat.needsUpdate = true;
        renderer.render(scene, camera);
        expect(renderer.imageAxes(panel)!.u.y).toBeCloseTo(-1, 5);
        expect(renderer.imageAxes(panel)!.v.x).toBeCloseTo(1, 5);
        expect(renderer.imageAxes(panel, 2)).toBe(null);
        map.repeat[1] = 0;
        expect(renderer.imageAxes(panel)).toBe(null);
    } finally { renderer.dispose(); }
});

it("image axes > optional scene audit and mapped UV1 read baked buffers without splitting them", () => {
    const renderer = new Renderer({ width: 32, height: 32, present: false, upscaler: "off" });
    try {
        const scene = new Scene(), camera = new PerspectiveCamera(45, 1), map = corners();
        const vertices = new Float32Array(3 * 16);
        for (let i = 0; i < 3; i++) {
            const x = i === 1 ? 1 : 0, y = i === 2 ? 1 : 0;
            vertices.set([x - 0.5, y - 0.5, 0, 0, 0, 1, x, y, 1, 0, 0, 1, x, 1 - y], i * 16);
        }
        const g = new BakedGeometry(vertices, new Uint32Array([0,2,1]), [-0.5,-0.5,0], [0.5,0.5,0]);
        map.channel = 1;
        const panel = new Mesh(g, new MeshBasicMaterial({ map, side: DoubleSide }));
        scene.add(panel); camera.position.z = 2;
        renderer.render(scene, camera);
        expect(renderer.imageAxes(panel)!.v.y).toBeCloseTo(1, 5);
        expect("audit" in (renderer.sceneSnapshot().meshes as object[])[0]!).toBe(false);
        const rows = renderer.sceneSnapshot(0, 1, true).meshes as { audit: unknown }[];
        expect(rows[0]!.audit).toEqual({source:"baked", vertices:3, triangles:1, channels:["position","normal","tangent","uv"],
            layoutErrors:[], normalsCompared:1, issues:{opposedNormals:{count:1, unit:"triangle", first:0}}});
        expect(Object.keys(g.attributes)).toEqual([]);
    } finally { renderer.dispose(); }
});
