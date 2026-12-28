import { BufferAttribute, Color, DirectionalLight, DoubleSide, Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, OrthographicCamera, PerspectiveCamera, SphereGeometry, PlaneGeometry, Renderer, Scene, SlangMaterial, VirtualGeometry, VirtualMesh } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

const modes = ["raster","hybrid","pt","reference"] as const;
function setup() {
    const renderer = new Renderer({ width:16, height:16, present:false, upscaler:"off" });
    renderer.antialiasing = "none"; renderer.autoExposure = false;
    renderer.gi.enabled = renderer.ao.enabled = renderer.caustics.enabled = renderer.radianceCache.enabled = renderer.rayTracedGi = false;
    renderer.virtualGeometry.settings.backend = "cpu"; renderer.virtualGeometry.settings.blocking = true; renderer.virtualGeometry.settings.poolMB = 1;
    renderer.reference.maxRadiance = 0; renderer.reference.maxBounces = 0; renderer.reference.spp = renderer.reference.samplesPerFrame = 16;
    const camera = new PerspectiveCamera(10,1,0.001,10); camera.position.z = 1;
    const scene = new Scene(); scene.background = new Color(0,0,0);
    return {renderer,camera,scene};
}
function page(name: string, size: number, alpha: number) {
    const shape = new PlaneGeometry(size,size);
    const data = new Float32Array(shape.vertexCount * 4).fill(1);
    for (let i = 3; i < data.length; i+=4) data[i] = alpha;
    shape.setAttribute("color",new BufferAttribute(data,4));
    return VirtualGeometry.bakeMeshes(`.nova/vg/route130-${name}.nvg`,[shape]);
}

it("virtual routing > parallel projection preserves detail at fixed screen size", async () => {
    const {renderer,scene}=setup(), vg=renderer.virtualGeometry;
    renderer.mode="raster"; renderer.resize(129,129); renderer.rayTracedReflections=false;
    vg.settings.poolMB=8; vg.settings.occlusionCulling=false;
    const g=VirtualGeometry.bakeMeshes(".nova/vg/parallel.nvg",[new SphereGeometry(.8,96,64)]);
    scene.add(new VirtualMesh(g,0,new MeshBasicMaterial()));
    async function count(camera: OrthographicCamera | PerspectiveCamera, z:number) {
        camera.position.z=z;
        for (let i=0;i<12;i++) {
            renderer.render(scene,camera);
            await linearSceneRgb(renderer);
        }
        expect(vg.stats.blocked).toBe(0);
        expect(vg.stats.triangles).toBeGreaterThan(0);
        return vg.stats.triangles;
    }
    try {
        const parallel=new OrthographicCamera(-1,1,1,-1,.01,100), perspective=new PerspectiveCamera(50,1,.01,100);
        const near=await count(parallel,2);
        expect(await count(parallel,30)).toBe(near);
        const close=await count(perspective,2);
        expect(await count(perspective,30)).toBeLessThan(close);
        vg.settings.errorPixels=10;
        expect(await count(parallel,2)).toBeLessThan(near);
    } finally { renderer.dispose(); g.dispose(); }
});

it("virtual routing > forward layers use the complete source and restore pages when opaque", async () => {
    const {renderer,camera,scene} = setup();
    const geometry = page("blend",2,0.5), rows: object[] = [], failures: string[] = [];
    const mat = new MeshBasicMaterial({color:0x00ff00, vertexAlpha:true, transparent:true});
    const vm = new VirtualMesh(geometry,0,mat,2); vm.count = 1;
    const back = new Mesh(new PlaneGeometry(4,4),new MeshBasicMaterial({color:0xff0000})); back.position.z = -1;
    scene.add(back,vm);
    try {
        for (const mode of modes) {
            renderer.mode = mode; mat.transparent = true; mat.needsUpdate = true; vm.count = 1;
            vm.setMatrixAt(0,new Matrix4());
            for (const state of ["one","two","moved","opaque","restored"] as const) {
                if (state === "two") { vm.count = 2; vm.setMatrixAt(1,new Matrix4().makeTranslation(0,0,0.1)); }
                if (state === "moved") vm.setMatrixAt(0,new Matrix4().makeTranslation(10,0,0));
                if (state === "opaque" || state === "restored") { mat.transparent = state !== "opaque"; mat.needsUpdate = true; }
                renderer.render(scene,camera);
                const rgb = await linearSceneRgb(renderer), expected = state === "opaque" ? 1 : state === "two" ? 0.75 : 0.5;
                let green = 0, deviation = 0;
                for (let i = 0; i < rgb.length; i+=3) {
                    green += rgb[i+1]!;
                    deviation = Math.max(deviation, Math.abs(rgb[i]! + rgb[i+1]! - 1), Math.abs(rgb[i+2]!));
                }
                green /= 256;
                const active = renderer.virtualGeometry.active;
                const tolerance = mode === "reference" ? 5 * Math.sqrt(expected*(1-expected)/(16*256)) + 0.0005 : 0.001;
                if (!(Math.abs(green - expected) <= tolerance && deviation < 0.001 && active === (state === "opaque" && mode !== "reference"))) failures.push(`${mode}:${state}`);
                rows.push({mode,state,expected,green,deviation,active});
                writeFile(".nova/route130-blend.json",JSON.stringify({rows,failures}));
            }
        }
    } finally { renderer.dispose(); geometry.dispose(); }
    expect(failures).toEqual([]);
});

it("virtual routing > shadow-only source respects alpha, casting and instance motion", async () => {
    const geometry = page("shadow",0.4,0), rows: object[] = [], failures: string[] = [];
    try {
        for (const mode of modes) for (const rays of mode === "reference" ? [true] : [false,true]) {
            const {renderer,camera,scene} = setup(); renderer.mode = mode; renderer.rayTracedShadows = rays;
            const target = new Mesh(new PlaneGeometry(2,2),new MeshPhysicalMaterial({color:0xffffff,specularIntensity:0})); target.receiveShadow = true;
            const mat = new MeshPhysicalMaterial({alphaTest:0.5,color:0,specularIntensity:0,side:DoubleSide});
            const vm = new VirtualMesh(geometry,0,mat); vm.position.set(0.5,0,0.5); vm.castShadow = true;
            const sun = new DirectionalLight(0xffffff,4*Math.PI); sun.position.set(1,0,1); sun.angularSize = 0; sun.castShadow = true;
            sun.shadow.mapSize.set(512,512); sun.shadow.contactLength = 0; sun.shadow.distance = 8;
            scene.add(target,vm,sun);
            try {
                for (const state of ["blocked","hole","disabled","moved","returned"] as const) {
                    mat.vertexAlpha = state === "hole"; mat.needsUpdate = true; vm.castShadow = state !== "disabled";
                    vm.setMatrixAt(0,new Matrix4().makeTranslation(0,state === "moved" ? 2 : 0,0));
                    renderer.render(scene,camera);
                    const value = (await linearSceneRgb(renderer))[3*(8*16+8)]!;
                    // The offline integrator traces every real surface, independent of playable caster masks.
                    const blocked = state === "blocked" || state === "returned" || (mode === "reference" && state === "disabled");
                    if (!(blocked ? value < 0.01 : value > 0.1)) failures.push(`${mode}:${rays}:${state}`);
                    if (mode === "reference" && state === "disabled") {
                        const regular = new Mesh(new PlaneGeometry(0.4,0.4),mat);
                        regular.position.copy(vm.position); regular.castShadow = false;
                        vm.visible = false; scene.add(regular);
                        renderer.render(scene,camera);
                        const ordinary = (await linearSceneRgb(renderer))[3*(8*16+8)]!;
                        scene.remove(regular); renderer.render(scene,camera);
                        const absent = (await linearSceneRgb(renderer))[3*(8*16+8)]!;
                        vm.visible = true;
                        if (!(ordinary < 0.01 && absent > 0.1)) failures.push("reference:ordinary-vs-absent");
                        rows.push({mode,rays,state,value,ordinary,absent});
                    } else rows.push({mode,rays,state,value});
                    writeFile(".nova/route130-shadow.json",JSON.stringify({rows,failures}));
                }
            } finally { renderer.dispose(); }
        }
    } finally { geometry.dispose(); }
    expect(failures).toEqual([]);
});

it("virtual routing > disk-only inputs reject requests that need the absent full source", () => {
    const g = page("missing",1,1); g.dispose();
    const geo = VirtualGeometry.open(g.path), failed: string[] = [];
    try {
        for (const request of ["blend","shadow"]) {
            const {renderer,camera,scene} = setup(); renderer.mode = "raster"; renderer.rayTracedShadows = false;
            const vm = new VirtualMesh(geo,0,new MeshBasicMaterial({transparent:request === "blend"})); vm.castShadow = request === "shadow";
            const sun = new DirectionalLight(); sun.castShadow = true; sun.position.z = 1; scene.add(vm,sun);
            try { renderer.render(scene,camera); failed.push(request); }
            catch (e) { if (!String(e).includes("NV-RENDER-0003")) throw e; }
            finally { renderer.dispose(); }
        }
    } finally { geo.dispose(); }
    expect(failed).toEqual([]);
});

it("virtual routing > a project-defined forward shader draws the full mesh and preserves the ray source role", async () => {
    const geometry = page("custom",2,1), {renderer,scene,camera} = setup();
    const vm = new VirtualMesh(geometry,0,new SlangMaterial({ file:"graphics-variant.slang", defines:["LEVEL=2"] }));
    scene.add(vm);
    try {
        for (const mode of ["raster","hybrid","pt"] as const) {
            renderer.mode = mode; renderer.render(scene,camera);
            const values = await linearSceneRgb(renderer);
            expect(values.length).toBe(768);
            expect(values.every((v,i) => v === [2,4,0][i%3])).toBe(true);
            expect([vm.referenceMesh()!.rayOnly,renderer.virtualGeometry.active]).toEqual([true,false]);
        }
    } finally { renderer.dispose(); geometry.dispose(); }
});

it("virtual routing > ray-only transparent geometry does not become an opaque mirror hit", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of modes) {
        const {renderer,camera,scene} = setup(); renderer.mode = mode;
        renderer.rayTracedReflections = true; renderer.reference.maxBounces = 1;
        const mirror = new Mesh(new PlaneGeometry(4,4), new MeshPhysicalMaterial({ color:0xffffff, metalness:1, roughness:0 }));
        const green = new Mesh(new PlaneGeometry(40,40),new MeshBasicMaterial({ transparent:true, color:0x00ff00, side:DoubleSide }));
        const red = new Mesh(green.geometry,new MeshBasicMaterial({color:0xff0000, side:DoubleSide}));
        green.rayOnly = red.rayOnly = true; green.position.z = 2; red.position.z = 3; scene.add(mirror,green,red);
        try {
            for (const opacity of [1,0,1]) {
                green.material.opacity = opacity; green.material.needsUpdate = true;
                renderer.render(scene,camera);
                const offset = 3 * (8*16 + 8), rgb = (await linearSceneRgb(renderer)).slice(offset,offset+3);
                if (!(rgb[opacity]! > 0.5 && rgb[1-opacity]! < 0.01)) failures.push(`${mode}:${opacity}`);
                rows.push({mode,opacity,rgb}); writeFile(".nova/route130-reflect.json",JSON.stringify({rows,failures}));
            }
        } finally { renderer.dispose(); }
    }
    expect(failures).toEqual([]);
});
