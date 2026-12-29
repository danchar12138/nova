import { BufferAttribute, Color, DataTexture, DirectionalLight, DoubleSide, InstancedMesh, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, VirtualGeometry, VirtualMesh } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

const modes = ["raster", "hybrid", "pt", "reference"] as const;
const cases = ["opacity", "equal", "uv0", "transform", "uv1", "clip1", "rgb", "rgba", "zero", "zero8", "absent", "tangent", "all"] as const;
type TestCase = typeof cases[number];

function fixture(kind: TestCase) {
    const geometry = new PlaneGeometry(4, 4, 6, 6);
    const add = (key: string, values: number[], bytes = false): void => {
        const size = values.length, data = Array.from({ length: geometry.vertexCount * size }, (_, i) => values[i % size]!);
        geometry.setAttribute(key, new BufferAttribute(bytes ? new Uint8Array(data) : new Float32Array(data), size, bytes));
    };
    const physical = kind === "tangent";
    const second = ["uv1", "clip1", "all"].includes(kind);
    const color = ["rgb", "rgba", "zero", "zero8", "absent", "all"].includes(kind);
    if (!physical) add("uv", [0.25, 0.5]);
    if (second) add("uv1", [0.75, 0.5]);
    if (physical || kind === "all") add("tangent", [0, 1, 0, 1]);
    if (color && kind !== "absent") {
        if (kind === "rgba") add("color", [64, 128, 255, 255], true);
        else if (kind === "zero" || kind === "zero8") add("color", [0, 0, 0, 0], kind === "zero8");
        else add("color", [0.25, 0.5, 1]);
    }
    const texels = physical ? [0.9, 0.5, 0.8, 1, 0.9, 0.5, 0.8, 1] : [1, 0, 0, 0, 0, 1, 0, kind === "clip1" ? 0 : 1];
    const texture = new DataTexture(new Float32Array(texels), 2, 1, "rgba32f");
    texture.generateMipmaps = false; texture.magFilter = texture.minFilter = "nearest";
    texture.channel = second ? 1 : 0;
    if (kind === "transform") texture.offset[0] = 0.5;
    const mat = physical ? new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, specularIntensity: 0, side: DoubleSide }) :
        new MeshBasicMaterial({ color: 0xffffff, side: DoubleSide });
    if (mat instanceof MeshPhysicalMaterial) mat.normalMap = texture;
    else if (kind === "opacity" || kind === "equal") mat.opacity = kind === "opacity" ? 0.25 : 0.5;
    else if (!color || kind === "all") mat.map = texture;
    mat.vertexColors = color;
    if (!physical && (!color || kind === "all")) mat.alphaTest = 0.5;
    return { geometry, mat };
}

async function sample(mode: typeof modes[number], kind: TestCase, virtual: boolean): Promise<number[]> {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = mode; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.radianceCache.enabled = renderer.rayTracedGi = false;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0;
    renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
    const { geometry, mat } = fixture(kind);
    const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
    scene.background = new Color(0, 0, 0); camera.position.z = 2;
    let geo: VirtualGeometry | undefined;
    try {
        if (virtual) {
            geo = VirtualGeometry.bakeMeshes(".nova/vg/surface120.nvg", [new PlaneGeometry(1, 1), geometry], { threads: 1 });
            if (mode === "raster") { geo.dispose(); geo = VirtualGeometry.open(geo.path); }
            scene.add(new VirtualMesh(geo, 1, mat));
        } else scene.add(new InstancedMesh(geometry, mat, 1));
        if (kind === "tangent") {
            const light = new DirectionalLight(0xffffff, Math.PI); light.position.set(0, 1, 1); light.angularSize = 0; scene.add(light);
        }
        renderer.render(scene, camera);
        return await linearSceneRgb(renderer);
    } finally { renderer.dispose(); geo?.dispose(); }
}

it("virtual material streams > preserves alpha coverage, UV1, color and tangent through raster pages", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of modes) for (const kind of cases) {
        const control = await sample(mode, kind, false), actual = await sample(mode, kind, true);
        const expected = { opacity: [0,0,0], equal: [1,1,1], uv0: [0,0,0], transform: [0,1,0], uv1: [0,1,0], clip1: [0,0,0],
            zero: [0,0,0], zero8: [0,0,0], absent: [1,1,1], rgb: [0.25,0.5,1], rgba: [64/255,128/255,1], tangent: null, all: [0,0.5,0] }[kind];
        const difference = Math.max(...actual.map((x, i) => Math.abs(x - control[i]!)));
        const absolute = expected ? Math.max(...actual.map((x, i) => Math.max(Math.abs(x - expected[i % 3]!), Math.abs(control[i]! - expected[i % 3]!)))) : null;
        if (actual.length !== 768 || control.length !== 768 || !(difference <= 0.002) || (absolute === null ? !(Math.max(...control) > 0.1) : !(absolute <= 0.0005))) failures.push(`${mode}:${kind}`);
        rows.push({ mode, kind, difference, absolute, control: control.slice(0, 3), actual: actual.slice(0, 3) });
        writeFile(".nova/virtual-material120.json", JSON.stringify({ rows, failures }));
    }
    expect(failures).toEqual([]);
});

it("virtual material streams > keeps the material slot and cutout depth correct as ordinary meshes enter and leave", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false, upscaler: "off" });
    renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.gi.enabled = renderer.ao.enabled = false;
    renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
    const geometry = new PlaneGeometry(4, 4, 12, 12);
    const uv = geometry.getAttribute("uv")!;
    geometry.setAttribute("uv1", new BufferAttribute(Float32Array.from(uv.array, (v, i) => i % 2 ? v : 1 - v), 2));
    const texture = new DataTexture(new Float32Array([0,1,0,1, 0,1,0,0]), 2, 1, "rgba32f");
    texture.generateMipmaps = false; texture.magFilter = texture.minFilter = "nearest"; texture.channel = 1;
    const mat = new MeshBasicMaterial({ color: 0xffffff, map: texture, side: DoubleSide });
    const scene = new Scene(), camera = new PerspectiveCamera(10, 1, 0.01, 20);
    scene.background = new Color(0,0,0); camera.position.z = 2;
    const geo = VirtualGeometry.bakeMeshes(".nova/vg/slot120.nvg", [geometry], { threads: 1 });
    try {
        const front = new VirtualMesh(geo, 0, mat);
        const back = new InstancedMesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0xff0000 }), 1);
        back.position.z = -1; scene.add(front);
        const rows = [];
        for (const [background, clip] of [[false, true], [true, true], [true, false], [false, false], [false, true]] as const) {
            if (background && !back.parent) scene.add(back);
            if (!background && back.parent) scene.remove(back);
            if ((mat.alphaTest > 0) !== clip) { mat.alphaTest = clip ? 0.5 : 0; mat.needsUpdate = true; }
            renderer.render(scene, camera);
            const values = await linearSceneRgb(renderer);
            expect(values.length).toBe(768);
            const error = Math.max(...values.map((v, i) => {
                const hole = clip && Math.floor(i / 3) % 16 < 8;
                return Math.abs(v - (hole ? (background && i % 3 === 0 ? 1 : 0) : (i % 3 === 1 ? 1 : 0)));
            }));
            rows.push({ background, clip, error, left: values.slice(0, 3), right: values.slice(45, 48) });
        }
        writeFile(".nova/slot120.json", JSON.stringify(rows));
        expect(Math.max(...rows.map(row => row.error))).toBeLessThan(0.0005);
    } finally { renderer.dispose(); geo.dispose(); }
});

it("exact graphics > a cold vertex cutout preserves its silhouette through resident cluster selection", async () => {
    const grid = new PlaneGeometry(2,2,128,128), position = grid.getAttribute("position")!;
    grid.deleteAttribute("tangent");
    const colors = new Float32Array(grid.vertexCount*4).fill(1);
    for (let i=0; i<grid.vertexCount; ++i) {
        const x = (position.getX(i)+1)*4%1-.5, y = (position.getY(i)+1)*4%1-.5;
        colors[i*4+3] = (x/.32)**2 + (y/.46)**2 <= 1 ? 1 : 0;
    }
    grid.setAttribute("color",new BufferAttribute(colors,4));
    const pages = VirtualGeometry.bakeMeshes(".nova/vg/cutout.nvg",[grid],{threads:1,compress:false});
    const material = new MeshBasicMaterial({vertexAlpha:true,alphaTest:.5});
    const source = new Scene(), clustered = new Scene(), camera = new PerspectiveCamera(60,1,.01,500);
    source.background = clustered.background = new Color(0,0,0);
    source.add(new Mesh(grid,material));
    clustered.add(new VirtualMesh(pages,0,material));
    const renderer = new Renderer({width:256,height:256,upscaler:"off",present:false});
    try {
        renderer.autoExposure = renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = false;
        const settings = renderer.virtualGeometry.settings;
        const info = pages.meshes[0]!;
        expect(info.coveragePages).toBeGreaterThan(0);
        expect(info.coveragePages).toBeLessThanOrEqual(4);
        expect(info.coverageOffset).toBeGreaterThan(0);
        expect(info.coveragePages).toBeLessThan(pages.pageCount);
        settings.poolMB = .5; settings.blocking = true; settings.backend = "cpu";
        for (const z of [2,12,60,2,5,2]) {
            material.vertexAlpha = z !== 5;
            material.needsUpdate = true;
            camera.position.set(z*.003,0,z);
            renderer.render(source,camera);
            const ref = (await renderer.sceneColor.readFloats("rgb")).pixels;
            renderer.render(clustered,camera);
            const actual = (await renderer.sceneColor.readFloats("rgb")).pixels;
            let covered = 0, changed = 0;
            for (let i=0; i<ref.length; i+=3) {
                if (ref[i]!>.5) covered++;
                if ((ref[i]!>.5) !== (actual[i]!>.5)) changed++;
            }
            expect(covered).toBeGreaterThan(0);
            expect(changed).toBe(0);
            expect(renderer.virtualGeometry.stats.residentPages).toBe(info.coveragePages);
            expect(renderer.virtualGeometry.stats.coverageReady).toBe(1);
            expect(renderer.virtualGeometry.stats.pagesEvicted).toBe(0);
        }
        // Mixed material instances must not discard the opaque instance's required roots.
        const plain = new VirtualMesh(pages,0,new MeshBasicMaterial());
        plain.position.x = 1.3;
        clustered.add(plain);
        renderer.render(clustered,camera);
        const mixed = renderer.virtualGeometry.stats;
        const snapshot = () => renderer.sceneSnapshot().virtualGeometry as {meshes: {coverage:string}[]};
        expect(snapshot().meshes.map(row => row.coverage)).toEqual(["feedback","feedback"]);
        expect(mixed.coverageOverBudget).toBe(1);
        expect(mixed.coverageReady).toBe(0);
        const mixedPixels = (await renderer.sceneColor.readFloats("rgb")).pixels;
        expect(mixedPixels[(128*256+220)*3]!).toBeGreaterThan(.5);
        clustered.remove(plain);
        renderer.render(clustered,camera);
        expect(mixed.coverageReady).toBe(1);
        expect(mixed.coverageOverBudget).toBe(0);
        expect(snapshot().meshes[0]!.coverage).toBe("protected");
        renderer.render(source,camera);
        expect(renderer.sceneSnapshot().virtualGeometry === undefined).toBe(true);
        // Submitted pages include asynchronous completions. Do not assume any IO timing.
        for (const budget of [3, 32]) {
            const asyncRenderer = new Renderer({width:64,height:64,upscaler:"off",present:false});
            try {
                const vg = asyncRenderer.virtualGeometry;
                vg.settings.poolMB = 16;
                vg.settings.backend = "cpu";
                vg.settings.maxLoadsPerFrame = budget;
                asyncRenderer.render(clustered,camera);
                expect(pages.pageCount).toBeGreaterThan(3);
                expect(vg.stats.residentPages + vg.stats.pendingLoads).toBe(Math.min(budget,info.coveragePages));
                vg.settings.blocking = true;
                asyncRenderer.render(clustered,camera);
                expect(vg.stats.pendingLoads).toBe(0);
            } finally { asyncRenderer.dispose(); }
        }
    } finally { renderer.dispose(); pages.dispose(); }
});
