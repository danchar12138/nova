import { Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SlangMaterial, createGraphicsPipeline } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("graphics variants > isolates project vertex and pixel macros in the combined color and motion draw", async () => {
    const renderer = new Renderer({ width: 16, height: 16, present: false }); renderer.autoExposure = false; renderer.antialiasing = "none";
    const scene = new Scene(), camera = new PerspectiveCamera(40, 1, 0.01, 10); camera.position.z = 1;
    const file = "graphics-variant.slang", macros = ["LEVEL=2"];
    const a = new SlangMaterial({ file }), b = new SlangMaterial({ file, defines: macros });
    macros[0] = "LEVEL=4";
    const plane = new Mesh(new PlaneGeometry(2, 2), a); scene.add(plane);
    try {
        for (const material of [a, b, a, b]) {
            plane.material = material; renderer.render(scene, camera);
            const image = await renderer.sceneColor.read(); const view = new DataView(image.data);
            const offset = 8 * image.rowPitch + 8 * 8;
            expect([view.getUint16(offset, true), view.getUint16(offset + 2, true)]).toEqual(material === a ? [0x3c00, 0x4000] : [0x4000, 0x4400]);
        }
        expect(b.defines).toEqual(["LEVEL=2"]);
    } finally { renderer.dispose(); }
});

it("graphics variants > rejects unrepresentable manifest macros before lookup", () => {
    for (const macro of ["", "A\tB", "A\nB", "A\rB", "A\x1fB", "A\0B"]) {
        let rejected = false;
        try {
            createGraphicsPipeline({ file: "graphics-variant.slang", vertexEntry: "vsMain", pixelEntry: "psMain", defines: [macro] }).dispose();
        } catch (error) { rejected = String(error).includes("invalid graphics macro"); }
        expect(rejected).toBe(true);
    }
});

it("exact graphics > displaced forward pixels respect world bounds and depth without borrowing opaque identity", async () => {
    const r = new Renderer({width:32,height:32,present:false,upscaler:"off"});
    r.autoExposure = false; r.antialiasing = "none";
    const scene = new Scene(), camera = new PerspectiveCamera(60,1,0.1,10);
    camera.position.z = 2;
    const material = new SlangMaterial({file:"graphics-variant.slang",defines:["SHIFT_X=-2"],maxDisplacement:2});
    const front = new Mesh(new PlaneGeometry(1,1),material);
    front.position.x = 2; front.scale.set(0.25,0.25,0.25); scene.add(front);
    const back = new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({color:0x000000}));
    back.position.z = -1; scene.add(back);
    try {
        expect(material.clone().maxDisplacement).toBe(2);
        for (const invalid of [-1,NaN,Infinity]) expect(() => { material.maxDisplacement = invalid; }).toThrow("NV-RENDER-0001");
        expect(material.maxDisplacement).toBe(2);
        for (const [extra,cull,visible] of [[2,true,true],[0,true,false],[null,true,true],[0,false,true],[0,true,false]] as const) {
            material.maxDisplacement = extra; r.frustumCulling = cull;
            r.render(scene,camera);
            const [depth,id,rgb] = await Promise.all([r.inspectDepth(16,16),r.inspectPixel(16,16),linearSceneRgb(r)]);
            expect(id.objectId).toBe(back.id);
            expect(rgb[3*(16*32+16)]).toBe(visible ? 1 : 0);
            expect(Math.abs(depth.point!.z - (visible ? 0 : -1))).toBeLessThan(0.00001);
            expect(depth.frame).toBe(id.frame);
        }
        material.maxDisplacement = 2;
        for (const transparent of [false,true]) {
            material.transparent = transparent; material.depthWrite = transparent;
            r.render(scene,camera);
            expect(Math.abs((await r.inspectDepth(16,16)).point!.z+1)).toBeLessThan(0.00001);
        }
    } finally { r.dispose(); }
});

it("exact graphics > depth retains the submitted sample, projection, dimensions and frame across pending reads", async () => {
    const r = new Renderer({width:32,height:32,present:false,upscaler:"off"});
    const scene = new Scene(), camera = new OrthographicCamera(-1,1,1,-1,0.1,10);
    camera.position.z = 3;
    const mesh = new Mesh(new PlaneGeometry(1,1)); scene.add(mesh);
    const refused = (x:number) => r.inspectDepth(x,16).then(()=>false,()=>true);
    try {
        expect(await refused(16)).toBe(true);
        r.antialiasing = [[-.25,.25],[.25,-.25]];
        r.render(scene,camera);
        expect(await refused(32)).toBe(true);
        expect(await refused(.5)).toBe(true);
        const first = r.inspectDepth(16,16), clear = r.inspectDepth(0,0);
        r.antialiasing = "none"; r.resize(64,48); mesh.position.z = 1;
        r.render(scene,camera);
        const [a,b,c] = await Promise.all([first,clear,r.inspectDepth(32,24)]);
        expect(a.frame+1).toBe(c.frame);
        expect(b.point).toBeNull(); expect(b.depth).toBe(0);
        expect(Math.abs(a.point!.x-.25/16)).toBeLessThan(0.00001);
        expect(Math.abs(a.point!.y+.75/16)).toBeLessThan(0.00001);
        expect(Math.abs(a.point!.z)).toBeLessThan(0.00001);
        expect(Math.abs(c.point!.z-1)).toBeLessThan(0.00001);
        expect(c.depth).toBeGreaterThan(a.depth);
        r.resize(32,32); r.resize(64,48);
        expect(await refused(16)).toBe(true);
        expect(await r.inspectPixel(16,16).then(()=>false,()=>true)).toBe(true);
    } finally { r.dispose(); }
    expect(await refused(16)).toBe(true);
});
