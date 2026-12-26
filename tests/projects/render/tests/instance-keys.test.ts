import { Color, encodePng, fs, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Raycaster, Renderer, Scene, Vector3, PostEffect, type GpuTexture, type PostContext, VirtualGeometry, VirtualMesh } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

it("local edits > instance keys follow a moving object through dense swaps and compaction", async () => {
    const create = () => {
        const r = new Renderer({width:96,height:64,present:false,upscaler:"off"});
        r.mode = "raster"; r.ao.enabled = r.gi.enabled = r.caustics.enabled = false;
        r.debugView = "motion"; r.autoExposure = false; r.antialiasing = "none";
        return r;
    };
    const a = create(), b = create(), scene = new Scene(), camera = new PerspectiveCamera(55,1.5,0.1,10);
    const mesh = new InstancedMesh(new PlaneGeometry(0.6,0.6),new MeshPhysicalMaterial(),3);
    const dx = 0.015, shift = 0.5*60*dx*camera.projectionMatrix.elements[0]/3;
    camera.position.z = 3; scene.add(mesh); scene.background = new Color(0);
    const rows: object[] = [];
    function publish(keys: number[], step: number) {
        for (const [i,key] of keys.entries()) mesh.setMatrixAt(i,new Matrix4().makeTranslation(key === 0 ? -1 : key === 1 ? 1 : step*dx,0,0));
        mesh.setInstanceKeys(keys);
        keys.fill(0); // caller may reuse the array immediately
    }
    async function observe(r: Renderer, steps: number) {
        r.render(scene,camera);
        const value = (await linearSceneRgb(r))[3*(32*96+48)], expected = 0.5-steps*shift;
        rows.push({value,expected});
        expect(Math.abs(value-expected)).toBeLessThan(0.001);
    }
    try {
        publish([0,57,1],0); await observe(a,0); await observe(b,0);
        const pending = Promise.all([a.inspectPixel(48,32),a.inspectPixel(27,32),a.inspectPixel(68,32),a.inspectPixel(0,0)]);
        publish([57,1,0],1); await observe(a,1);
        const [old,left,right,empty] = await pending;
        expect(left.instanceKey).toBe(0); expect(right.instanceKey).toBe(1); expect(empty.kind).toBe("empty");
        expect(old.instanceKey).toBe(57); expect(old.instance).toBe(1);
        publish([1,57],2); await observe(a,1); await observe(b,2);
        const pixel = await b.inspectPixel(48,32);
        const hit = new Raycaster(new Vector3(0,0,3)).intersectObject(mesh)[0]!;
        expect(hit.instanceKey).toBe(57); expect(hit.instanceId).toBe(1);
        expect(pixel.instanceKey).toBe(hit.instanceKey); expect(pixel.instance).toBe(hit.instanceId);
        publish([0xffffffff,1],-4); await observe(a,0);
        expect((await a.inspectPixel(48,32)).instanceKey).toBe(0xffffffff);
        mesh.position.x = dx; publish([0,1,0xffffffff],-3); await observe(a,2);
        await observe(a,0); expect(a.graphicsSnapshot()?.packedInstances).toBe(0);
        mesh.setMatrixAt(2,new Matrix4().makeTranslation(-2*dx,0,0)); await observe(a,1);
        expect(a.graphicsSnapshot()?.packedInstances).toBe(1);
        expect(()=>mesh.setInstanceKeys([1,1])).toThrow("duplicate");
        expect(()=>mesh.setInstanceKeys([0xffffffff,0xffffffff])).toThrow("duplicate");
        expect(()=>{ mesh.count = 4; }).toThrow("count");
        expect(mesh.count).toBe(3);
        for (const bad of [-1,NaN,1.5,2**32]) expect(()=>mesh.setInstanceKeys([bad])).toThrow("uint32");
        expect(()=>mesh.setInstanceKeys([1,2,3,4])).toThrow("count");
        expect(mesh.instanceKeyAt(2)).toBe(0xffffffff);
        mesh.setInstanceKeys(null); await observe(a,0); expect(mesh.instanceKeyAt(2)).toBe(2);
        publish([0,1,2],4); await observe(a,0);
        mesh.count = 0; a.render(scene,camera);
        publish([2],0); await observe(a,0);
    } finally { a.dispose(); b.dispose(); fs.writeFile(".nova/key-motion.json",JSON.stringify(rows)); }
});

it("local edits > instance keys retain virtual page motion and resolve submitted visibility through a refill", async () => {
    const r = new Renderer({width:96,height:64,present:false,upscaler:"off"});
    r.mode = "raster"; r.ao.enabled = r.gi.enabled = r.caustics.enabled = false;
    r.debugView = "motion"; r.autoExposure = false; r.antialiasing = "none";
    r.virtualGeometry.settings.backend = "cpu"; r.virtualGeometry.settings.blocking = true; r.virtualGeometry.settings.poolMB = 1;
    const pages = VirtualGeometry.bakeMeshes(".nova/vg/instance-keys.nvg",[new PlaneGeometry(0.6,0.6)]);
    const scene = new Scene(), camera = new PerspectiveCamera(55,1.5,0.1,10);
    const vm = new VirtualMesh(pages,0,new MeshBasicMaterial(),3);
    camera.position.z = 3; scene.add(vm);
    try {
        vm.setMatrixAt(0,new Matrix4().makeTranslation(-1,0,0));
        vm.setMatrixAt(2,new Matrix4().makeTranslation(1,0,0));
        vm.setInstanceKeys([23,99,0]);
        r.render(scene,camera);
        const before = r.inspectPixel(48,32);
        vm.setMatrixAt(0,new Matrix4().makeTranslation(0.015,0,0));
        vm.setMatrixAt(1,new Matrix4().makeTranslation(-1,0,0));
        vm.setInstanceKeys([99,23]); r.render(scene,camera);
        const [old,after,rgb] = await Promise.all([before,r.inspectPixel(48,32),linearSceneRgb(r)]);
        expect(old.kind).toBe("virtual"); expect(old.instanceKey).toBe(99); expect(old.instance).toBe(1);
        expect(old.objectId).toBe(vm.id); expect(old.meshIndex).toBe(0); expect(old.cluster).toBe(0);
        expect(after.instanceKey).toBe(99); expect(after.instance).toBe(0);
        expect(rgb[3*(32*96+48)]).toBeCloseTo(0.5-0.5*60*0.015*camera.projectionMatrix.elements[0]/3,3);
        expect(vm.rayProxy()!.instanceKeyAt(0)).toBe(99);
        expect(vm.referenceMesh()!.instanceKeyAt(1)).toBe(23);
        expect(vm.rayProxies(0,0,3)[0]!.instanceKeyAt(0)).toBe(99);
    } finally { r.dispose(); pages.dispose(); }
});

it("local edits > instance keys keep reconstructed subpixel motion invariant under permutation", async () => {
    const scene = new Scene(), camera = new PerspectiveCamera(90,1.5,0.01,100);
    scene.background = new Color(0);
    const r = new Renderer({width:96,height:64,present:false,upscaler:"taa"});
    const ref = new Renderer({width:96,height:64,present:false,upscaler:"taa"});
    const g = new PlaneGeometry(0.55,20), mat = new MeshBasicMaterial({color:0xffffff});
    const mesh = new InstancedMesh(g,mat,39), stable = new InstancedMesh(g,mat,39);
    const fixed = new Scene(); fixed.background = new Color(0); fixed.add(stable); scene.add(mesh);
    const control = new Renderer({width:96,height:64,present:false,upscaler:"taa"});
    const unkeyed = new InstancedMesh(g,mat,39), wrong = new Scene();
    wrong.background = new Color(0); wrong.add(unkeyed);
    const rows: number[] = [], errors: number[] = [], coverage: number[] = [], mae: number[] = [];
    const data = new Uint8Array(96*3*18*4*4);
    try {
        for (const view of [r,ref,control]) {
            view.mode = "raster"; view.antialiasing = "taa";
            view.gi.enabled = view.ao.enabled = view.caustics.enabled = false;
        }
        for (let f = 0; f < 18; f++) {
            const keys = Array.from({length:39},(_,i)=>(i+f*7)%39);
            for (const [i,k] of keys.entries()) {
                const world = new Matrix4().makeTranslation((k-19)*1.9+f*0.167,0,-32);
                mesh.setMatrixAt(i,world); stable.setMatrixAt(k,world); unkeyed.setMatrixAt(i,world);
            }
            mesh.setInstanceKeys(keys);
            r.render(scene,camera); ref.render(fixed,camera); control.render(wrong,camera);
            const [a,b,c] = await Promise.all([linearSceneRgb(r),linearSceneRgb(ref),linearSceneRgb(control)]);
            expect(a.some(v=>v>0.1)).toBe(true);
            let diff = 0, error = 0;
            for (let i = 0; i < a.length; i++) {
                diff = Math.max(diff,Math.abs(a[i]-b[i]));
                error = Math.max(error,Math.abs(c[i]-b[i]));
            }
            rows.push(diff); errors.push(error);
            // At z=-32 each unit projects to one pixel. Integrate the moving rectangles over a central scanline.
            const ideal = new Float64Array(96);
            for (const k of keys) {
                const center = 48 + (k-19)*1.9 + f*0.167;
                for (let x = 0; x < 96; x++) ideal[x] += Math.max(0,Math.min(x+1,center+0.275)-Math.max(x,center-0.275));
            }
            let energy = 0, absolute = 0;
            for (let x = 0; x < 96; x++) {
                const value = b[(32*96+x)*3];
                energy += value; absolute += Math.abs(value-ideal[x]);
            }
            coverage.push(energy/(39*0.55)); mae.push(absolute/96);
            for (const [column,image] of [b,c,a].entries()) for (let x = 0; x < 96; x++) for (let row = 0; row < 4; row++) {
                const i = 4*((f*4+row)*288+96*column+x);
                data.fill(Math.round(255*Math.min(1,Math.max(0,image[(32*96+x)*3]))),i,i+3); data[i+3] = 255;
            }
        }
        fs.writeFile(".nova/key-taa.png",encodePng({width:288,height:72,data}));
        expect(Math.max(...rows)).toBeLessThan(0.001);
        expect(Math.max(...errors)).toBeGreaterThan(0.05);
        // An identical reference can still lose most of the signal. Also check against exact pixel coverage.
        expect(Math.min(...coverage)).toBeGreaterThan(0.60);
        expect(Math.max(...coverage)).toBeLessThan(1.10);
        expect(mae.slice(8).reduce((a,b)=>a+b,0)/10).toBeLessThan(0.17);
    } finally { r.dispose(); ref.dispose(); control.dispose(); fs.writeFile(".nova/key-taa.json",JSON.stringify({rows,errors,coverage,mae})); }
});

it("local edits > keyed translucent motion follows coverage after swaps, holds and visibility gaps", async () => {
    const r = new Renderer({width:96,height:64,present:false,upscaler:"off"});
    r.mode = "raster"; r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    r.antialiasing = "none"; r.autoExposure = false;
    const scene = new Scene(), camera = new PerspectiveCamera(90,1.5,0.1,100);
    const back = new Mesh(new PlaneGeometry(128,128),new MeshBasicMaterial({color:0x0000ff})); back.position.z = -48;
    const mat = new MeshBasicMaterial({color:0xff0000,transparent:true,opacity:0.5});
    const moving = new InstancedMesh(new PlaneGeometry(14,14),mat,2);
    scene.add(back,moving);
    class Read extends PostEffect {
        readonly name = "read";
        motion!: GpuTexture;
        apply(ctx: PostContext, input: GpuTexture): GpuTexture { this.motion = ctx.motion; return input; }
    }
    const tap = r.effects.add(new Read());
    const rows: object[] = [];
    try {
        for (const [frame,[x,opacity,expected]] of [[0,0.5,0],[1,0.5,-0.5],[2,0.75,-1],[3,0.2,0],[3,0.75,0],[0,0,0],[-2,0.75,0]].entries()) {
            mat.opacity = opacity; mat.needsUpdate = true;
            moving.visible = opacity > 0;
            moving.setMatrixAt(frame%2,new Matrix4().makeTranslation(x,0,-32));
            moving.setMatrixAt(1-frame%2,new Matrix4().makeTranslation(-32,0,-32));
            moving.setInstanceKeys(frame%2 ? [4,5] : [5,4]);
            r.render(scene,camera);
            const [image,hit,rgb] = await Promise.all([tap.motion.read(),r.inspectPixel(48,32),linearSceneRgb(r)]);
            const bits = new DataView(image.data).getUint16(32*image.rowPitch+48*4,true), exp = (bits>>>10)&31;
            const px = 96*(bits&32768 ? -1 : 1)*((bits&1023)+(exp ? 1024 : 0))*2**(Math.max(1,exp)-25);
            const red = rgb[(32*96+48)*3];
            rows.push({frame,opacity,expected,px,red});
            expect(hit.objectId).toBe(back.id);
            expect(Math.abs(red-opacity)).toBeLessThan(0.002);
            expect(Math.abs(px-expected)).toBeLessThan(0.002);
        }
    } finally { r.dispose(); fs.writeFile(".nova/key-forward.json",JSON.stringify(rows)); }
});
