import { Animator, Color, MeshBasicMaterial, Skeleton, Skin, BakedGeometry, DeformedGeometry, EditableMesh, fs, GpuGeometryCache, Mesh, MeshPhysicalMaterial,
    MeshSurfaceSampler, PerspectiveCamera, Physics, Raycaster, Renderer, Scene, SkinnedMesh, surfaceAttribute, Vector3 } from "nova";
import { expect, it } from "nova/test";
import { linearSceneRgb } from "./linear-scene-rgb";

function fixture(dx = 0.015, dz = 0) {
    const vertices = new Float32Array(48), deltas = new Float32Array(24), weights = [0];
    for (const [i,[x,y]] of [[-4,-4],[4,-4],[0,4]].entries()) {
        vertices.set([x,y,0,0,0,1,0.25,0.5,1,0,0,1,0.75,0.25],16*i);
        new Uint16Array(vertices.buffer).set([0x3800,0,0,0x3c00],32*i+28);
        deltas[8*i] = dx; deltas[8*i+2] = dz;
    }
    const source = new BakedGeometry(vertices,Uint32Array.of(0,1,2),[-4,-4,0],[4,4,0]);
    source.bakedColors = true;
    const geo = new DeformedGeometry(source,{weights,deltas,count:1,node:-1},1);
    const mesh = new SkinnedMesh(geo,new MeshPhysicalMaterial(),null,null);
    const scene = new Scene(), camera = new PerspectiveCamera(55,1.5,0.1,10);
    scene.add(mesh); camera.position.z = 3;
    return { scene, camera, mesh, geo, weights };
}
function view() {
    const r = new Renderer({ width:96, height:64, present:false, upscaler:"off" });
    r.mode = "raster"; r.ao.enabled = r.gi.enabled = r.caustics.enabled = r.rayTracedReflections = r.rayTracedGi = false;
    r.antialiasing = "none"; r.debugView = "motion"; r.autoExposure = false;
    return r;
}

it("project deformation > GPU motion matches displayed poses on first, held, resumed and alternating views", async () => {
    const {scene,camera,mesh,geo,weights} = fixture(), a = view(), b = view(), rows: object[] = [];
    const delta = 0.5 * 60 * 0.015 * camera.projectionMatrix.elements[0]! / camera.position.z;
    async function draw(r: Renderer, target: number, current: number, previous: number) {
        weights[0] = target; r.render(scene,camera);
        const rgb = await linearSceneRgb(r), red = rgb[3*(32*96+48)]!;
        const actual = new Float32Array(await geo.deformed!.read())[0]!, last = new Float32Array(await geo.prevPositions!.read())[0]!;
        const expected = 0.5 - (current-previous)*delta;
        rows.push({ view: r === a ? "a" : "b", frame:r.info.frame, skin:geo.lastSkinFrame, target, actual, last, expected, red });
        expect(actual).toBeCloseTo(-4 + current*0.015,5);
        expect(last).toBeCloseTo(-4 + previous*0.015,5);
        expect(Math.abs(red-expected)).toBeLessThan(0.001);
    }
    try {
        await draw(a,0,0,0); const first = geo.deformed!;
        await draw(a,1,1,0); mesh.updateInterval = 2;
        await draw(b,7,7,7); const second = geo.deformed!;
        expect(first === second).toBe(false);
        await draw(a,2,1,1); await draw(b,8,8,7);
        await draw(a,3,3,1); await draw(b,9,8,8);
        b.dispose(); expect(second.disposed).toBe(true); expect(first.disposed).toBe(false);
        await draw(a,4,3,3); await draw(a,5,5,3); await draw(a,6,5,5);
        mesh.visible = false; a.render(scene,camera);
        let absent = false;
        try { await a.readPose(mesh); } catch (error) { absent = String(error).includes("NV-RENDER-0001"); }
        expect(absent).toBe(true);
        mesh.visible = true;
        await draw(a,8,8,8); await draw(a,9,9,8);
        mesh.updateInterval = 4;
        await draw(a,10,9,9); await draw(a,11,11,9);
        await draw(a,12,11,11); await draw(a,13,11,11); await draw(a,14,11,11);
    } finally { a.dispose(); b.dispose(); geo.dispose(); fs.writeFile(".nova/pose-motion.json",JSON.stringify(rows)); }
});

it("project deformation > one held GPU pose survives a new submission and matches sampling, picking and collision", async () => {
    const {scene,camera,mesh,geo,weights} = fixture(0,0.25), r = view(), world = new Physics({autoStep:false});
    try {
        mesh.updateInterval = 2; r.mode = "hybrid"; r.ao.enabled = true;
        r.render(scene,camera); expect(r.accelStats.blasBuilds).toBe(1);
        weights[0] = 1; mesh.position.z = 0.5; r.render(scene,camera);
        expect(r.accelStats.blasRefits).toBe(1);
        weights[0] = 2; r.render(scene,camera);
        expect(r.accelStats.blasRefits).toBe(0);
        const material = mesh.material; mesh.material = new MeshPhysicalMaterial(); mesh.position.z = -1;
        const pixel = await r.inspectPixel(48,32); expect(pixel.materialId).toBe(material.id);
        expect(pixel.objectId).toBe(mesh.id); expect(pixel.triangle).toBe(0);
        // An unpublished CPU change must not substitute new topology for the submitted draw.
        geo.source.bakedIndices[0] = 2;
        const pending = r.readPose(mesh), held = r.readPose(mesh,"positions");
        r.render(scene,camera);
        const moved = r.readPose(mesh,"positions");
        const [first,second] = await Promise.all([held,moved]);
        expect(first.frame).toBe(3); expect(first.skinFrame).toBe(2);
        expect(first.geometry.attributes.position.getZ(0)).toBe(0.25);
        expect(first.matrixWorld.elements[14]).toBe(0.5);
        expect(second.geometry.attributes.position.getZ(0)).toBe(0.5);
        expect(Array.from(first.geometry.index!.array)).toEqual([0,1,2]);
        const {frame,skinFrame,geometry,matrixWorld} = await pending;
        expect(Array.from(geometry.index!.array)).toEqual([0,1,2]);
        expect(frame).toBe(3); expect(skinFrame).toBe(2); expect(matrixWorld.elements[14]).toBe(0.5);
        expect(geometry.getAttribute("position")!.getZ(0)).toBe(0.25);
        expect((await r.readPose(mesh)).geometry.getAttribute("position")!.getZ(0)).toBe(0.5);
        const hit = new MeshSurfaceSampler(geometry,{ transform:matrixWorld }).sample(0,0.25,0.5);
        expect(hit.point.z).toBe(0.75);
        expect(surfaceAttribute(hit,"uv1")).toEqual([0.75,0.25]);
        expect(surfaceAttribute(hit,"color")).toEqual([0.5,0,0,1]);
        geometry.applyMatrix4(matrixWorld);
        const picked = new Raycaster(new Vector3(0,0,3)).intersectObject(new Mesh(geometry))[0]!;
        expect(picked.distance).toBeCloseTo(2.25,5);
        world.addBody(EditableMesh.fromGeometry(geometry,{allowBoundary:true}).toStaticMesh());
        expect(world.raycast([0,0,3],[0,0,-1],6)!.distance).toBeCloseTo(picked.distance,5);
        expect(geo.source.bakedVertices[2]).toBe(0);
    } finally { world.dispose(); r.dispose(); geo.dispose(); }
});

it("project deformation > concurrent vertex ranges keep the submitted view, transform and held pose across scratch growth", async () => {
    const {scene,camera,mesh,geo,weights} = fixture(0,0.25), a = view(), b = view();
    try {
        weights[0] = 1; mesh.position.z = 0.5; a.render(scene,camera);
        weights[0] = 2; mesh.updateInterval = 3; a.render(scene,camera);
        const tail = a.readPosePositions(mesh,2), two = a.readPosePositions(mesh,0,2);
        mesh.position.z = -1; weights[0] = 3; b.render(scene,camera);
        const other = b.readPosePositions(mesh,1,1);
        weights[0] = 4; a.render(scene,camera);
        const [last, pair, single, all] = await Promise.all([tail,two,other,a.readPosePositions(mesh)]);
        expect([last.frame,last.skinFrame,last.first,last.positions.byteLength]).toEqual([2,1,2,12]);
        expect(Array.from(last.positions)).toEqual([0,4,0.25]);
        expect(Array.from(pair.positions)).toEqual([-4,-4,0.25,4,-4,0.25]);
        expect(Array.from(single.positions)).toEqual([4,-4,0.75]);
        expect(last.matrixWorld.elements[14]).toBe(0.5); expect(single.matrixWorld.elements[14]).toBe(-1);
        expect(Array.from(all.positions)).toEqual([-4,-4,1,4,-4,1,0,4,1]);
        expect(all.frame).toBe(3); expect(all.skinFrame).toBe(3);
        all.positions.fill(0);
        expect(Array.from((await a.readPosePositions(mesh,1)).positions)).toEqual([4,-4,1,0,4,1]);
        for (const [first,count] of [[-1,1],[0,0],[1,3],[3,1],[0.5,1],[0,NaN],[Infinity,1]] as const) {
            let rejected = false;
            try { await a.readPosePositions(mesh,first,count); } catch (e) { rejected = String(e).includes("NV-GEOMETRY-0001"); }
            expect(rejected).toBe(true);
        }
        mesh.visible = false; a.render(scene,camera);
        let stale = false;
        try { await a.readPosePositions(mesh); } catch (e) { stale = String(e).includes("NV-RENDER-0001"); }
        expect(stale).toBe(true);
    } finally { a.dispose(); b.dispose(); geo.dispose(); }
});

it("project deformation > recycled packed vertices never alias returned channels or simultaneous poses", async () => {
    const {mesh,geo,weights} = fixture(0,0.125), cache = new GpuGeometryCache();
    try {
        const submit = (frame: number) => {
            weights[0] = frame;
            mesh.updateSkin(cache,frame);
            return geo.readPose(cache);
        };
        const first = await submit(1);
        const pending = [submit(2), submit(3), submit(4)];
        const poses = [first, ...await Promise.all(pending)];
        const last = submit(5);
        cache.dispose();
        poses.push(await last);
        for (const [i,pose] of poses.entries()) {
            expect(pose.frame).toBe(i+1);
            const p = pose.geometry.attributes.position!;
            expect(p.getZ(0)).toBe((i+1)*0.125);
            expect(pose.geometry.attributes.color!.getX(0)).toBe(0.5);
            expect(Array.from(pose.geometry.index!.array)).toEqual([0,1,2]);
            p.array.fill(0); pose.geometry.attributes.color!.array.fill(0); pose.geometry.index!.array.fill(0);
        }
    } finally { cache.dispose(); geo.dispose(); }
});

it("project deformation > successive local XYZ views feed static collision snapshots without changing the original pose", async () => {
    const {mesh,geo,weights} = fixture(0,0.125), cache = new GpuGeometryCache(), world = new Physics({autoStep:false});
    const indices = Uint32Array.of(99,0,1,2,99).subarray(1,4);
    try {
        for (let frame = 1; frame <= 12; frame++) {
            weights[0] = frame % 5 - 2;
            mesh.updateSkin(cache,frame);
            const {positions} = await geo.readPosePositions(cache);
            const storage = new Float32Array(positions.length+2);
            storage.set(positions,1);
            const body = world.addBody({shape:"mesh",motion:"static",vertices:storage.subarray(1,-1),indices});
            storage.fill(0);
            expect(world.raycast([0,0,3],[0,0,-1],6)!.distance).toBeCloseTo(3-weights[0]!*0.125,5);
            body.remove();
        }
    } finally { world.dispose(); cache.dispose(); geo.dispose(); }
});

it("project deformation > custom GPU cache selects the pose and releases views independently", async () => {
    const {mesh,geo,weights} = fixture(0,0.25), a = new GpuGeometryCache(), b = new GpuGeometryCache();
    try {
        a.getGeometry(geo);
        let rejected = false;
        try { await geo.readPose(a); } catch (error) { rejected = String(error).includes("NV-GEOMETRY-0001"); }
        expect(rejected).toBe(true);
        mesh.updateInterval = 0; expect(() => mesh.updateSkin(a,1)).toThrow("updateInterval");
        mesh.updateInterval = 3; mesh.updatePhase = 1;
        expect(mesh.updateSkin(a,1)).toBe(true);
        weights[0] = 1; expect(mesh.updateSkin(a,2)).toBe(true);
        weights[0] = 2; expect(mesh.updateSkin(a,2)).toBe(true);
        const current = a.getGeometry(geo);
        expect(new Float32Array(await current.prevVertices!.read())[2]).toBe(0);
        expect(mesh.updateSkin(a,3)).toBe(false);
        weights[0] = 3; expect(mesh.updateSkin(b,1)).toBe(true);
        const other = b.getGeometry(geo);
        const held = await geo.readPose(a);
        expect(held.frame).toBe(3); expect(held.skinFrame).toBe(2);
        expect(held.geometry.getAttribute("position")!.getZ(0)).toBe(0.5);
        expect((await geo.readPose(b)).geometry.getAttribute("position")!.getZ(0)).toBe(0.75);
        a.release(geo); expect(current.vertices.disposed && current.prevVertices!.disposed).toBe(true);
        expect(other.vertices.disposed).toBe(false);
        weights[0] = 4; expect(mesh.updateSkin(a,4)).toBe(true);
        expect(new Float32Array(await geo.prevPositions!.read())[2]).toBe(1);
        geo.dispose(); expect(other.vertices.disposed).toBe(true);
    } finally { a.dispose(); b.dispose(); geo.dispose(); }
});

it("project deformation > preserve all active morphs, signed tiny weights and recovery", async () => {
    const {geo:base} = fixture(), count = 33, deltas = new Float32Array(count*3*8), weights = new Array<number>(count).fill(1);
    for (let i=0; i<count; i++) for (let vertex=0; vertex<3; vertex++) deltas[(i*3+vertex)*8+2] = i === 32 ? 4096 : 0.03125;
    weights[32] = -(2 ** -15);
    const geo = new DeformedGeometry(base.source,{weights,deltas,count,node:-1},1);
    const mesh = new SkinnedMesh(geo,new MeshPhysicalMaterial(),null,null), cache = new GpuGeometryCache();
    async function check(expected: number) {
        mesh.updateSkin(cache);
        const {geometry} = await geo.readPose(cache);
        expect(geometry.getAttribute("position")!.getZ(2)).toBe(expected);
    }
    try {
        await check(0.875);
        weights.fill(0,0,32); await check(-0.125);
        weights[32] = NaN; expect(() => mesh.updateSkin(cache)).toThrow("weight");
        weights[32] = 0; await check(0);
        weights[0] = -1; await check(-0.03125);
    } finally { cache.dispose(); geo.dispose(); base.dispose(); }
});

it("project deformation > large signed poses stay visible and only real changes reset reference accumulation", async () => {
    const {scene,camera,mesh,geo,weights} = fixture(32), r = view(), rows: object[] = [];
    mesh.material = new MeshBasicMaterial(); scene.background = new Color(0,0,0);
    r.pt.accumulate = true; r.pt.accumulateAfter = 1; r.radianceCache.enabled = false;
    r.debugView = ""; r.reference.spp = 4; r.reference.samplesPerFrame = 2; r.reference.maxBounces = 0;
    try {
        for (const mode of ["raster","reference","pt"] as const) {
            r.mode = mode;
            for (const [world,weight,samples] of [[0,0,2],[0,0,4],[0,1,2],[0,1,4],[0,0,2],[-32,1,2],[32,-1,2],[32,-1,4]] as const) {
                mesh.position.x = world; weights[0] = weight;
                r.render(scene,camera);
                const rgb = await linearSceneRgb(r), red = rgb[3*(32*96+48)]!;
                const shot = await r.readPose(mesh);
                const x = shot.geometry.getAttribute("position")!.getX(2) + shot.matrixWorld.elements[12]!;
                rows.push({mode,world,weight,x,red,samples:mode === "reference" ? r.reference.samples : mode === "pt" ? r.ptSamples : 0});
                expect(x).toBe(world+32*weight);
                expect(Math.abs(red - (x === 0 ? 1 : 0))).toBeLessThan(0.001);
                if (mode === "reference") expect(r.reference.samples).toBe(samples);
                if (mode === "pt") expect(r.ptSamples).toBe(samples/2);
            }
        }
    } finally { r.dispose(); geo.dispose(); fs.writeFile(".nova/pose-bounds.json",JSON.stringify(rows)); }
});

it("project deformation > joint and morph bounds match the current view without GPU readback for culling", async () => {
    const {geo,scene,camera,mesh,weights} = fixture(4), r = view(), cache = new GpuGeometryCache();
    const rig = new Skeleton(["root"],[-1],[0,0,0,0,0,0,1,1,1,1]);
    const animator = new Animator(rig);
    const skin = new Skin(rig,[0],new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]));
    const source = geo.source as BakedGeometry;
    source.setSkin([0,1,2,3], [0,0,0], [1,1,1]);
    const skinned = new SkinnedMesh(geo,mesh.material,animator,skin);
    scene.remove(mesh); scene.add(skinned); skinned.position.x = -48;
    try {
        for (const [joint,weight,visible] of [[0,0,false],[40,1,true],[48,-1,false],[56,-1,true]] as const) {
            animator.writeLocal(Float32Array.of(joint,0,0,0,0,0,1,2,1,1)); weights[0] = weight;
            r.render(scene,camera);
            const hit = await r.inspectPixel(48,32);
            expect(hit.kind === "mesh").toBe(visible);
            skinned.updateSkin(cache);
            const bounds = cache.getGeometry(geo).poseBounds!;
            const snapshot = await geo.readPose(cache), p = snapshot.geometry.getAttribute("position")!;
            for (let i = 0; i < p.count; i++) expect(bounds.containsPoint(new Vector3().fromBufferAttribute(p,i))).toBe(true);
            expect(p.getX(2)).toBe(joint+8*weight);
        }
    } finally { r.dispose(); cache.dispose(); geo.dispose(); animator.dispose(); rig.dispose(); }
});
