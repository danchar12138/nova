import { Atmosphere, BufferAttribute, BufferUsage, Color, CoverageSamples, DataTexture, Mesh, MeshBasicMaterial,
    type GpuTexture, type PostContext, PostEffect, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SpatialResolve, TextureUsage,
    createBuffer, createComputePipeline, createTexture } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

function view() {
    const r = new Renderer({width:32,height:32,present:false,upscaler:"off"});
    r.mode = "raster"; r.autoExposure = r.gi.enabled = r.ao.enabled = r.caustics.enabled = false;
    return r;
}

it("exact graphics > coverage groups use both IDs, nonadjacent samples and bit 31 in a project shader", async () => {
    const coverage = new CoverageSamples(), shifts = SpatialResolve.rotated4();
    const textures = shifts.map(() => createTexture({width:3,height:1,format:"rg32uint",usage:TextureUsage.CopyDst|TextureUsage.Sampled}));
    const output = createBuffer({size:72,usage:BufferUsage.Storage|BufferUsage.CopySrc});
    const shader = createComputePipeline({file:"coverage-groups.slang",entry:"main"});
    try {
        for (let i = 0; i < 4; i++) textures[i]!.write(new Uint32Array([5,7, 5,i%2, i,7]));
        const run = (count: number) => {
            const table = coverage.bind(Array.from({length:count},(_,i) => textures[i%4]!),Array.from({length:count},(_,i) => shifts[i%4]!));
            shader.dispatch({table, output:output.uav},[3]);
            return output.read();
        };
        expect(() => run(33)).toThrow("NV-RENDER-0001");
        expect(() => coverage.bind(textures.slice(1),shifts)).toThrow("NV-RENDER-0001");
        expect(() => coverage.bind(textures,[[0,0],[0,0],[0,.51],[0,0]])).toThrow("NV-RENDER-0001");
        const invalid = createTexture({width:3,height:1,format:"rgba8unorm",usage:TextureUsage.Sampled});
        try { expect(() => coverage.bind([invalid],[[0,0]])).toThrow("NV-RENDER-0001"); }
        finally { invalid.dispose(); }
        expect(() => coverage.bind([invalid],[[0,0]])).toThrow("NV-RENDER-0001");
        const first = run(4), many = run(32), single = run(1);
        coverage.dispose();
        expect(textures.every(t => !t.disposed)).toBe(true);
        const data = await first, ids = new Uint32Array(data), offsets = new Float32Array(data);
        expect(Array.from(ids.slice(0,3))).toEqual([5,7,15]);
        expect(Array.from(ids.slice(6,9))).toEqual([5,1,10]);
        expect(Array.from(offsets.slice(9,11))).toEqual([.25,.125]);
        expect([ids[5],ids[11],ids[17]]).toEqual([1,2,4]);
        const all = new Uint32Array(await many);
        expect([all[2],all[8],all[14],all[17]]).toEqual([0xffffffff,0xaaaaaaaa,0x88888888,4]);
        expect(new Uint32Array(await single)[14]).toBe(1);
    } finally { coverage.dispose(); shader.dispose(); output.dispose(); for (const t of textures) t.dispose(); }
});

// Independent projection and blending oracle for the two triangles of the gradient panel.
// A partially transparent edge weights the covered samples differently after centroid shading.
function expected(x: number, y: number, perspective: boolean, lineX: number, z: number, shifts: [number,number][]) {
    const scale = perspective ? 18/16 : 1;
    const samples = shifts.map(([sx, sy]) => {
        const u = x + .5 - 16 - sx, v = y + .5 - 16 - sy;
        const line = Math.abs(u-lineX) < .275 && Math.abs(v) < 9;
        const panel = !line && Math.abs(u*scale) < 8 && Math.abs(v*scale) < 7.5;
        const veil = z < 0 && (!line || z > -16) && Math.max(Math.abs(u),Math.abs(v)) < 4.75*(perspective ? -16/z : 1);
        return { face:panel ? (u*15+v*16 < 0 ? 1 : 2) : 0, red:panel ? .625 + u*scale*.75/16 : line ? 4 : 0, veil };
    });
    let centroid = 0, full = 0;
    for (const s of samples) {
        const same = s.face ? samples.filter(t => t.face === s.face) : [s];
        const transmission = (s.veil ? .5 : 1)/samples.length;
        centroid += transmission * same.reduce((n,t) => n+t.red,0)/same.length;
        full += transmission * s.red;
    }
    return {centroid,full};
}

it("exact graphics > centroid coverage matches linear gradients and occlusion through transparent depth layers", async () => {
    const fast = view(), full = view(), scene = new Scene(); scene.background = new Color(0,0,1);
    const g = new PlaneGeometry(16,15);
    g.setAttribute("color",new BufferAttribute(new Float32Array([.25,0,0, 1,0,0, .25,0,0, 1,0,0]),3));
    const panel = new Mesh(g,new MeshBasicMaterial({vertexColors:true})); panel.position.z = -18;
    const line = new Mesh(new PlaneGeometry(.55,18),new MeshBasicMaterial({color:new Color(4,0,.5)})); line.position.z = -16;
    const veil = new Mesh(new PlaneGeometry(9.5,9.5),new MeshBasicMaterial({color:0x00ff00,transparent:true,opacity:.5}));
    scene.add(panel,line,veil);
    const cameras = [new PerspectiveCamera(90,1,.01,100),new OrthographicCamera(-16,16,16,-16,.01,100)];
    try {
        for (const camera of cameras) for (const z of [0,-17,-15,0]) {
            const shifts = SpatialResolve.rotated4();
            fast.antialiasing = {coverage:shifts}; full.antialiasing = shifts;
            veil.visible = z !== 0; veil.position.z = z;
            for (const x of [-.2,.25,.66]) {
                line.position.x = x; fast.render(scene,camera); full.render(scene,camera);
                const [a,b] = await Promise.all([linearSceneRgb(fast),linearSceneRgb(full)]);
                const snap = fast.graphicsSnapshot()!;
                expect(snap.spatialShading).toBe("centroid");
                expect(snap.spatialLayers).toBe(z ? 4 : 0);
                expect(snap.spatialScratchBytes).toBe(32*32*(z ? 84 : 24));
                let maxError = 0;
                for (let y = 0; y < 32; y++) for (let col = 0; col < 32; col++) {
                    const k = (y*32 + col)*3, ref = expected(col,y,camera === cameras[0],x,z,shifts);
                    maxError = Math.max(maxError, Math.abs(a[k]!-ref.centroid), Math.abs(b[k]!-ref.full),
                        Math.abs(a[k+1]!-b[k+1]!), Math.abs(a[k+2]!-b[k+2]!));
                }
                expect(maxError).toBeLessThan(.002);
                expect((await fast.inspectPixel(16,16)).objectId).toBe((await full.inspectPixel(16,16)).objectId);
            }
        }
        fast.resize(45,37); fast.antialiasing = {coverage:[[.1,.2],[.4,-.2]]}; fast.render(scene,cameras[0]!);
        expect(fast.graphicsSnapshot()?.spatialScratchBytes).toBe(45*37*8);
        fast.antialiasing = "none"; fast.render(scene,cameras[0]!);
        expect(fast.graphicsSnapshot()?.spatialScratchBytes).toBe(0);
        expect(fast.graphicsSnapshot()?.spatialShading).toBeNull();
    } finally { fast.dispose(); full.dispose(); }
});

it("exact graphics > coverage keeps sky behind moving fine geometry at every projection", async () => {
    const fast = view(), full = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const line = new Mesh(new PlaneGeometry(.55,14),new MeshBasicMaterial({color:new Color(7,.25,.125)}));
    line.position.z = -16; scene.add(line);
    const shifts = SpatialResolve.rotated4(); fast.antialiasing = {coverage:shifts}; full.antialiasing = shifts;
    try {
        for (const r of [fast,full]) { const sky = new Atmosphere(); sky.aerialPerspective = false; r.atmosphere = sky; }
        for (const x of [.2,.45,.75,16]) {
            line.position.x = x; fast.render(scene,camera); full.render(scene,camera);
            const [a,b] = await Promise.all([linearSceneRgb(fast),linearSceneRgb(full)]);
            expect(Math.max(...a.map((v,i) => Math.abs(v-b[i]!)/Math.max(1,b[i]!)))).toBeLessThan(.002);
        }
    } finally { fast.dispose(); full.dispose(); }
});

it("exact graphics > mixed coverage keeps last surface motion, picking and recovery after invalid options", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const line = new Mesh(new PlaneGeometry(.4,4),new MeshBasicMaterial({color:0xff0000}));
    scene.background = new Color(0,0,1); scene.add(line);
    const tap = r.effects.add(new class extends PostEffect {
        readonly name = "coverage-motion";
        motion!: GpuTexture;
        apply(ctx: PostContext, input: GpuTexture): GpuTexture { this.motion = ctx.motion; return input; }
    }());
    try {
        const shifts: [number,number][] = [[-.25,0],[.25,0]];
        const invalid = {coverage: shifts, unexpected: true}; r.antialiasing = invalid;
        expect(() => r.render(scene,camera)).toThrow("NV-RENDER-0001");
        for (const hit of [true,false]) {
            r.antialiasing = {coverage:shifts};
            line.position.set(0,0,-16); r.render(scene,camera);
            line.position.x = .25; r.render(scene,camera);
            const [image,pixel,rgb] = await Promise.all([tap.motion.read(),r.inspectPixel(16,16),linearSceneRgb(r)]);
            const k = (16*32+16)*3;
            expect(rgb.slice(k,k+3)).toEqual([.5,0,.5]);
            expect(pixel.objectId).toBe(hit ? line.id : undefined);
            const bits = new DataView(image.data).getUint16(image.rowPitch*16 + 16*4,true);
            // -0.25 pixels / 32 as binary16 for the moving line. Background has zero velocity.
            expect(hit ? Math.abs(bits-0xa000) : (bits & 0x7fff)).toBeLessThan(2);
            shifts.reverse();
        }
        expect(r.info.frame).toBe(4);
    } finally { r.dispose(); }
});

it("exact graphics > a moving texture edge inside one triangle distinguishes centroid and full shading", async () => {
    const r = view(), scene = new Scene(), camera = new PerspectiveCamera(90,1,.01,100);
    const texture = new DataTexture(new Uint8Array([0,0,0,255, 255,255,255,255]),2,1);
    texture.minFilter = texture.magFilter = "nearest"; texture.generateMipmaps = false;
    const panel = new Mesh(new PlaneGeometry(20,20),new MeshBasicMaterial({map:texture}));
    scene.add(panel);
    const shifts = SpatialResolve.rotated4();
    try {
        // The vertical texture boundary crosses the centroid but none of the four sample locations.
        for (const x of [.44,.56]) {
            panel.position.set(x,0,-16);
            for (const shared of [true,false]) {
                r.antialiasing = shared ? {coverage:shifts} : shifts; r.render(scene,camera);
                const red = (await linearSceneRgb(r))[3*(12*32+16)];
                expect(red).toBe(shared ? Number(x < .5) : .5);
                expect(r.graphicsSnapshot()?.spatialScratchBytes).toBe(32*32*(shared ? 24 : 16));
            }
        }
    } finally { r.dispose(); }
});
