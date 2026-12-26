import { Animator, BufferAttribute, BufferGeometry, Color, MeshBasicMaterial, Skeleton, Skin, BakedGeometry, DeformedGeometry, EditableMesh, fs, GpuGeometryCache, Mesh, MeshPhysicalMaterial,
    MeshSurfaceSampler, PerspectiveCamera, Physics, PlaneGeometry, Raycaster, Renderer, Scene, SkinnedMesh, surfaceAttribute, Vector3 } from "nova";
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

it("project deformation > local GPU updates preserve body identity, input order and previous data after rejection", async () => {
    const {mesh,geo,weights} = fixture(0,0.25), cache = new GpuGeometryCache(), world = new Physics({autoStep:false});
    try {
        const vertices = [-4,-4,0,4,-4,0,0,4,0], indices = [0,1,2];
        const options = {shape:"refitMesh", motion:"static", vertices, indices} as const;
        const body = world.addBody({...options,position:[1,2,3],shapeOffset:[0,0,0.5],userData:99,layer:4});
        vertices.fill(0); indices.fill(0);
        const cast = () => world.raycast([1,2,8],[0,0,-1],10,{layerMask:16})!;
        expect(cast().distance).toBeCloseTo(4.5,5);
        for(let frame=1;frame<=6;frame++) {
            weights[0] = frame;
            mesh.updateSkin(cache,frame);
            const pose = await geo.readPosePositions(cache,2,1);
            const stats = body.updateMesh(pose.positions,pose.first);
            expect([stats.changedVertices,stats.refitNodes,stats.refitTriangles]).toEqual([1,1,1]);
            expect(body.updateMesh(pose.positions,2).refitNodes).toBe(0);
            pose.positions.fill(0);
            const hit = cast();
            expect(hit.body===body).toBe(true); expect(hit.triangle).toBe(0);
            expect(hit.distance).toBeCloseTo(4.5-frame*0.125,5);
            expect(hit.normal[1]).toBeCloseTo(-frame*0.25/Math.hypot(8,frame*0.25),5);
            expect(body.state.userData).toBe(99);
        }
        expect(world.raycast([1,2,8],[0,0,-1],10,{layerMask:1})).toBeNull();
        expect(() => body.updateMesh([0,0,1])).toThrow("XYZ triples");
        expect(() => body.updateMesh([0,0,1],-1)).toThrow("firstVertex");
        expect(() => body.updateMesh([0,0,1],3)).toThrow("XYZ triples");
        expect(() => body.updateMesh([0,0,NaN],2)).toThrow("finite");
        expect(() => body.updateMesh([-4,-4,0],2)).toThrow("triangle 0");
        expect(cast().distance).toBeCloseTo(3.75,5);
        expect(() => world.addBody({...options,indices:[0,1,2]})).toThrow("degenerate");
        expect(() => world.addBodies(options,new Float32Array(7))).toThrow("addBody");
        expect(() => world.addBody({shape:"box"}).updateMesh([0,0,0],0)).toThrow("refitMesh");
        body.remove();
        expect(() => body.updateMesh([0,0,0],0)).toThrow("NV-HANDLE-0001");
    } finally {world.dispose();cache.dispose();geo.dispose();}
});

it("project deformation > replacing a world invalidates old bodies before an asynchronous pose arrives", async () => {
    const {mesh,geo} = fixture(), cache = new GpuGeometryCache(), old = new Physics({autoStep:false});
    const options = {shape:"refitMesh",motion:"static",vertices:[-1,-1,0,1,-1,0,0,1,0],indices:[0,1,2]} as const;
    const body = old.addBody({...options,vertices:[...options.vertices],indices:[...options.indices]});
    mesh.updateSkin(cache,1);
    const pending = geo.readPosePositions(cache);
    const next = new Physics({autoStep:false});
    try {
        const fresh = next.addBody({...options,vertices:[...options.vertices],indices:[...options.indices]});
        const pose = await pending;
        expect(old.active).toBe(false);expect(body.alive).toBe(false);expect(fresh.alive).toBe(true);
        expect(() => body.updateMesh(pose.positions)).toThrow("NV-HANDLE-0001");
        expect(() => body.remove()).toThrow("NV-HANDLE-0001");
        expect(() => next.removeBody(body)).toThrow("NV-HANDLE-0001");
        expect(next.raycast([2,-2,3],[0,0,-1],6)).toBeNull();
        expect(next.raycast([0,0,3],[0,0,-1],6)!.body===fresh).toBe(true);
    } finally { next.dispose();old.dispose();cache.dispose();geo.dispose(); }
});

it("project deformation > shuffled faces keep source IDs across leaf boundaries, expansion and shrink", () => {
    const world = new Physics({autoStep:false}), grid = new PlaneGeometry(4,4,32,32);
    try {
        const vertices = Float32Array.from(grid.attributes.position!.array), source = grid.index!.array;
        const indices = Uint32Array.from(source,(_,i) => source[((Math.floor(i/3)*997)%2048)*3+i%3]!);
        const body = world.addBody({shape:"refitMesh",motion:"static",vertices,indices});
        const center=16*33+16;
        for(const height of [2,-0.75,0.375,0]) {
            vertices[center*3+2]=height;
            const stats=body.updateMesh(vertices);
            expect(stats.changedVertices).toBe(1);
            expect(stats.refitTriangles).toBeGreaterThan(5);
            expect(stats.refitTriangles).toBeLessThan(64);
            expect(stats.storageBytes).toBeGreaterThan(vertices.byteLength+indices.byteLength);
            for(let i=0;i<indices.length;i+=3) {
                const face=indices.subarray(i,i+3);
                if (!face.includes(center) && i%141!==0) continue;
                const [x,y,z]=[0,1,2].map(k => face.reduce((sum,v) => sum+vertices[3*v+k]!,0)/3) as [number,number,number];
                const hit=world.raycast([x,y,3],[0,0,-1],6)!;
                expect(hit.triangle).toBe(i/3); expect(hit.distance).toBeCloseTo(3-z,4);
                if (!face.includes(center) && Math.abs(x)>0.5) {
                    const sweep=world.sweepSphere([x,y,3],[0,0,-1],6,0.01)!;
                    expect(sweep.triangle).toBe(i/3);expect(sweep.distance).toBeCloseTo(2.99,4);
                }
            }
            expect(world.overlapSphere([0,0,height+0.004],0.01).includes(body)).toBe(true);
            expect(world.overlapSphere([0,0,2.004],0.01).includes(body)).toBe(height===2);
        }
        const moved=new Float32Array([9,0,0,0.75,9]);
        body.updateMesh(moved.subarray(1,4),center);
        expect(world.debugLines().positions.some((value,i) => i%3===2 && value===0.75)).toBe(true);
    } finally { world.dispose(); }
});

it("project deformation > high-valence refits skip unused vertices and recover after a rejected collapse", () => {
    const world = new Physics({autoStep:false}), n = 256;
    // A shared hub, holes in the vertex numbering and a third face on the first radial edge.
    const xyz = new Float32Array((2*n+4)*3), indices:number[] = [];
    const ring = (i:number) => 2*(i%n)+2;
    for (let i=0;i<n;i++) {
        const a = 2*Math.PI*i/n;
        xyz.set([Math.cos(a),Math.sin(a),0],3*ring(i));
        const face = [0,ring(i),ring(i+1)];
        const k = i%3;
        indices.push(...face.slice(k),...face.slice(0,k));
    }
    xyz.set([0,0,-1],3*(2*n+2));
    indices.push(ring(0),0,2*n+2);
    try {
        const body = world.addBody({shape:"refitMesh",motion:"static",vertices:xyz,indices});
        for (const unused of [1,2*n-1,2*n+3]) {
            xyz[unused*3+2] = 3;
            const stats = body.updateMesh([0,0,3],unused);
            expect([stats.changedVertices,stats.refitNodes,stats.refitTriangles]).toEqual([1,0,0]);
        }
        function check(z:number) {
            xyz[2] = z;
            const fresh = world.addBody({shape:"refitMesh",motion:"static",vertices:xyz,indices,layer:4});
            for (let i=0;i<n;i++) {
                const a=ring(i)*3, b=ring(i+1)*3;
                const x=(xyz[a]!+xyz[b]!)/4, y=(xyz[a+1]!+xyz[b+1]!)/4;
                const hit=world.raycast([x,y,2],[0,0,-1],4,{layerMask:1})!;
                const rebuilt=world.raycast([x,y,2],[0,0,-1],4,{layerMask:16})!;
                expect(hit.triangle).toBe(i);
                expect(hit.distance).toBe(rebuilt.distance);
                // Float32 ray intersections on the narrow fan lose precision even on a fresh build.
                expect(Math.abs(hit.distance-(2-z/2))).toBeLessThan(1e-5);
            }
            fresh.remove();
        }
        for (const z of [0.5,-0.25,0.125]) {
            expect(body.updateMesh([0,0,z],0).refitTriangles).toBe(n+1);
            expect(()=>body.updateMesh([1,0,0],0)).toThrow("degenerate");
            check(z);
            expect(body.updateMesh([0,0,z],0).refitNodes).toBe(0);
            xyz[3*(2*n+2)+2] = z-2;
            const edge = body.updateMesh([0,0,z-2],2*n+2);
            expect(edge.refitTriangles).toBeGreaterThan(0);
            expect(edge.refitTriangles).toBeLessThan(n);
        }
    } finally { world.dispose(); }
});

it("project deformation > removing and teleporting supports wake only eligible neighbours at either endpoint", () => {
    const world = new Physics({autoStep:false});
    try {
        world.setLayerCollision(3,4,false);
        const slab = (x:number,layer:number,sensor=false) => world.addBody({shape:"box",motion:"static",layer,sensor,
            halfExtents:[1,0.125,1],position:[x,-0.125,0]});
        const support=slab(-6,3), middle=slab(0,1), sensor=slab(3,3,true);
        slab(6,1);
        const ball = (x:number,layer=0) => world.addBody({shape:"sphere",radius:0.2,position:[x,0.5,0],layer});
        const left=ball(-6), gap=ball(0), right=ball(6), filtered=ball(6.6,4);
        const active=()=>[left,gap,right,filtered].map(b=>b.state.active);
        for(let i=0;i<180;i++) world.step(1/60);
        expect(active()).toEqual([false,false,false,false]);
        support.setTransform([-6,-0.125,0],[0,0,0,-1]);
        sensor.setTransform([0,0,0]); sensor.remove();
        expect(active()).toEqual([false,false,false,false]);
        support.setTransform([6,-0.1,0]);
        expect(active()).toEqual([true,false,true,false]);
        middle.remove();
        expect(active()).toEqual([true,true,true,false]);
        for(let i=0;i<60;i++) world.step(1/60);
        expect(left.state.position![1]!).toBeLessThan(-1);
        expect(gap.state.position![1]!).toBeLessThan(-1);
        expect(right.state.position![1]!).toBeGreaterThan(0.2);
        expect(filtered.state.active).toBe(false);
    } finally { world.dispose(); }
});

it("project deformation > rotating a refitted floor wakes supported sleeping boxes and spheres when support drops", () => {
    const world = new Physics({autoStep:false});
    try {
        const grid=new PlaneGeometry(6,6,12,12), vertices=Float32Array.from(grid.attributes.position!.array);
        const floor=world.addBody({shape:"refitMesh",motion:"static",vertices,indices:Uint32Array.from(grid.index!.array),
            rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2],shapeOffset:[0,0,0.25],contactEvents:true});
        const box=world.addBody({shape:"box",position:[1,1,0],halfExtents:[0.2,0.2,0.2]}),
            ball=world.addBody({shape:"sphere",position:[-1,1,0],radius:0.2});
        const events=new Set<number>();
        world.onContact(e => {if(e.kind==="begin" && e.a===floor && e.b) events.add(e.b.id);});
        for(let i=0;i<150;++i) world.step(1/60);
        expect(events.size).toBe(2);
        for(const b of [box,ball]) {expect(b.state.active).toBe(false);expect(b.state.position![1]).toBeCloseTo(0.45,1);}
        expect(floor.updateMesh(vertices).changedVertices).toBe(0);
        expect(ball.state.active).toBe(false);
        for(let i=2;i<vertices.length;i+=3) vertices[i]=-1;
        floor.updateMesh(vertices);
        expect(box.state.active).toBe(true);expect(ball.state.active).toBe(true);
        for(let i=0;i<150;++i) world.step(1/60);
        for(const b of [box,ball]) expect(b.state.position![1]).toBeCloseTo(-0.55,1);
        expect(world.sweepSphere([0,3,0],[0,-1,0],6,0.1)!.distance).toBeCloseTo(3.65,4);
    } finally {world.dispose();}
});

it("project deformation > moving mesh carries opposite local supports without driving the entire body", () => {
    for (const substeps of [1, 4]) {
        const world = new Physics({autoStep:false, substeps, threads:2});
        try {
            const plane = new PlaneGeometry(6,6,12,12), vertices = Float32Array.from(plane.attributes.position!.array);
            const floor = world.addBody({shape:"refitMesh",motion:"static",vertices,indices:Uint32Array.from(plane.index!.array),
                rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2],shapeOffset:[0,0,0.25]});
            const balls = [-1,1].map(side => world.addBody({shape:"sphere",position:[side*1.23,0.45,-0.31],radius:0.2}));
            for (let i=0;i<150;i++) world.step(1/60);
            expect(balls.map(ball => ball.state.active)).toEqual([false,false]);
            let worst = 0;
            for (let i=1;i<=120;++i) {
                const h = 0.15 * (1-Math.cos(2*Math.PI*i/60));
                for (let j=0;j<vertices.length;j+=3) vertices[j+2] = h * Math.max(-1,Math.min(1,vertices[j]!*2));
                floor.moveMesh(vertices);
                world.step(1/60);
                for (const [index,ball] of balls.entries())
                    worst = Math.max(worst,Math.abs(ball.state.position![1]! - 0.45 - (index ? h : -h)));
            }
            expect(worst).toBeLessThan(0.0001);
            expect(world.stats().lastMeshSamples).toBe(substeps);
            expect(world.stats().lastMeshMoves).toBe(1);
            world.step(1/60);
            expect(world.stats().lastMeshSamples).toBe(0);
        } finally { world.dispose(); }
    }
});

it("project deformation > mesh motion samples a copied range, rejects intermediate collapse and clears removed targets", () => {
    const world = new Physics({autoStep:false,substeps:2,penetrationSlop:0.002});
    try {
        const floor = world.addBody({shape:"refitMesh",motion:"static",vertices:[-1,-1,0,1,-1,0,0,1,0],indices:[0,1,2]});
        const hit = () => world.raycast([0,0,3],[0,0,-1],6)!.distance;
        expect(world.stats().penetrationSlop).toBeCloseTo(0.002,6);
        expect(() => floor.moveMesh([0,-3,0],2)).toThrow("sample 1");
        expect(() => floor.moveMesh([0,NaN,0],2)).toThrow("moveMesh");
        expect(world.stats().pendingMeshMoves).toBe(0);
        const target = Float32Array.of(0,1,2);
        expect(floor.moveMesh(target,2).changedVertices).toBe(1);
        target.fill(0);
        expect(world.stats().pendingMeshMoves).toBe(1);
        expect(() => floor.updateMesh([0,1,0],2)).toThrow("pending");
        expect(() => floor.moveMesh([0,1,0],2)).toThrow("pending");
        expect(hit()).toBeCloseTo(3,5);
        world.step(1/60);
        expect(hit()).toBeCloseTo(2,5);
        expect(world.stats().pendingMeshMoves).toBe(0);
        expect(floor.moveMesh([0,1,2],2).changedVertices).toBe(0);
        floor.moveMesh([0,1,0],2);
        floor.remove();
        const next = world.addBody({shape:"box",motion:"static"});
        world.step(1/60);
        expect(world.stats().lastMeshMoves).toBe(0);
        expect(() => next.moveMesh([0,0,1],0)).toThrow("refitMesh");
    } finally { world.dispose(); }
});

it("project deformation > contact speed uses actual step duration and local triangle weights", () => {
    for (const hz of [60,120]) {
        const world = new Physics({autoStep:false,gravity:[0,0,0]});
        try {
            const ball = world.addBody({shape:"sphere",position:[0,0,0.2],radius:0.2,friction:0});
            const floor = world.addBody({shape:"refitMesh",motion:"static",contactEvents:true,
                vertices:[-2,-1,0,2,-1,0,0,3,0],indices:[0,1,2]});
            let speed = 0;
            world.onContact(c => { if (c.kind === "begin" && c.a === ball && c.b === floor) speed = c.speed; });
            floor.moveMesh([0,3,0.024],2);
            world.step(1/hz);
            // Project the sphere center onto z = slope * (1+y) before computing the moving vertex weight.
            const slope = 0.024/4, length = Math.hypot(1,slope);
            const y = slope * (0.2-slope) / (length*length);
            const expected = slope * (1+y) * hz / length;
            expect(speed).toBeCloseTo(expected,5);
            // The tilted normal leaves a small initial gap at that material point. Only resolve the overlap.
            const penetration = 0.2 - (0.2-slope)/length;
            expect(ball.state.linearVelocity![2]!).toBeCloseTo(penetration*hz/length,5);
        } finally {world.dispose();}
    }
});

it("project deformation > lateral mesh motion drives friction without pulling a detached body", () => {
    const world = new Physics({autoStep:false,substeps:2});
    try {
        const plane = new PlaneGeometry(4,4), vertices = Float32Array.from(plane.attributes.position!.array);
        const floor = world.addBody({shape:"refitMesh",motion:"static",vertices,indices:Uint32Array.from(plane.index!.array),
            rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2],friction:1});
        const ball = world.addBody({shape:"sphere",position:[0,0.2,0],radius:0.2,friction:1});
        for (let i=1;i<=30;i++) {
            for (let j=0;j<vertices.length;j+=3) vertices[j] = plane.attributes.position!.array[j]! + 0.003*i;
            floor.moveMesh(vertices);
            world.step(1/60);
        }
        expect(ball.state.position![0]!).toBeGreaterThan(0.02);
        for (let j=2;j<vertices.length;j+=3) vertices[j]=-0.3;
        floor.moveMesh(vertices);
        world.step(1/60);
        expect(ball.state.position![1]!).toBeGreaterThan(0.19);
    } finally {world.dispose();}
});

it("project deformation > exhausted contact budgets fail after advancing and never leak partial events", () => {
    expect(() => new Physics({substeps:0})).toThrow("substeps");
    expect(() => new Physics({penetrationSlop:-0.001})).toThrow("penetrationSlop");
    const world = new Physics({autoStep:false,maxContactConstraints:4,threads:1});
    try {
        const plane = new PlaneGeometry(32,4), vertices = Float32Array.from(plane.attributes.position!.array);
        const floor = world.addBody({shape:"refitMesh",motion:"static",vertices,indices:Uint32Array.from(plane.index!.array),
            rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2],contactEvents:true});
        const balls = Array.from({length:24},(_,i) => world.addBody({shape:"sphere",position:[i-12,0.2,0],radius:0.2}));
        let begins = 0;
        world.onContact(e => { if (e.kind === "begin") ++begins; });
        for (let j=2;j<vertices.length;j+=3) vertices[j]=0.01;
        floor.moveMesh(vertices);
        expect(() => world.step(1/60)).toThrow("maxContactConstraints=4");
        expect(world.stats().contactsDropped).toBe(true);
        expect(world.stats().pendingMeshMoves).toBe(0);
        expect(world.stats().lastMeshMoves).toBe(1);
        for (const ball of balls) ball.remove();
        world.step(1/60);
        expect(world.stats().contactsDropped).toBe(false);
        expect(begins).toBe(0);
    } finally {world.dispose();}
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

it("project deformation > reuse writes the submitted view without changing snapshots or leaking stale channels", async () => {
    const {scene,camera,mesh,geo,weights} = fixture(0,0.25), a = view(), b = view();
    const target = new BufferGeometry(), source = geo.source;
    source.polygonTriangles = Uint32Array.of(1);
    source.setAttribute("vertexId",new BufferAttribute(Uint32Array.of(7,8,9),1));
    source.setAttribute("materialId",new BufferAttribute(Uint32Array.of(3,3,3),1));
    const rejected = (p:Promise<unknown>) => p.then(()=>false,e=>String(e).includes("NV-GEOMETRY-0001"));
    try {
        a.render(scene,camera); b.render(scene,camera);
        const old = await a.readPose(mesh);
        const first = a.readPose(mesh,"all",target);
        const conflict = rejected(b.readPose(mesh,"positions",target));
        expect((await first).geometry === target).toBe(true); expect(await conflict).toBe(true);
        const {position:p, color, tangent} = target.attributes, index = target.index!, data = p!.array;
        expect(target.computeBoundingBox().max.z).toBe(0);
        weights[0] = 2; mesh.position.z = 0.25; a.render(scene,camera);
        const pending = a.readPose(mesh,"all",target);
        mesh.position.z = 1; source.attributes.vertexId!.array[0] = 99;
        const next = await pending;
        expect(next.matrixWorld.elements[14]).toBe(0.25);
        expect(target.attributes.position === p && p!.array === data && index === target.index).toBe(true);
        expect(target.attributes.color === color && target.attributes.tangent === tangent).toBe(true);
        expect(target.boundingBox === null).toBe(true);
        expect(target.computeBoundingBox().max.z).toBe(0.5);
        expect([color!.getX(0),tangent!.getX(0),target.attributes.vertexId!.getX(0),target.attributes.materialId!.getX(0)]).toEqual([0.5,1,7,3]);
        expect(target.polygonTriangles![0]).toBe(1);
        expect(target.polygonTriangles !== source.polygonTriangles).toBe(true);
        target.setAttribute("other",new BufferAttribute(new Float32Array(3),1));
        await b.readPose(mesh,"positions",target);
        expect(Object.keys(target.attributes).sort()).toEqual(["position","vertexId"]);
        expect(p!.getZ(0)).toBe(0);
        expect(target.attributes.vertexId!.getX(0)).toBe(99);
        await a.readPose(mesh,"all",target);
        expect(target.attributes.color!.getX(0)).toBe(0.5);
        expect(old.geometry.attributes.position!.getZ(0)).toBe(0);
        expect(Array.from(old.geometry.index!.array)).toEqual([0,1,2]);
        expect(await rejected(a.readPose(mesh,"all",source))).toBe(true);
        target.setIndex(new BufferAttribute(source.bakedIndices,1));
        expect(await rejected(a.readPose(mesh,"all",target))).toBe(true);
        target.setIndex(index); target.setAttribute("normal",p!);
        expect(await rejected(a.readPose(mesh,"all",target))).toBe(true);
        target.deleteAttribute("normal");
        const interrupted = rejected(a.readPose(mesh,"all",target));
        target.setAttribute("position",new BufferAttribute(geo.morph!.deltas.subarray(0,9),3));
        expect(await interrupted).toBe(true);
        expect(geo.morph!.deltas[2]).toBe(0.25);
        target.setAttribute("position",p!);
        expect((await a.readPose(mesh,"all",target)).geometry.attributes.position!.getZ(0)).toBe(0.5);
    } finally { a.dispose(); b.dispose(); geo.dispose(); }
});

it("project deformation > a streamed pose refits picking across both position and index changes", async () => {
    const grid = new PlaneGeometry(2,2,24,24);
    const source = new BufferGeometry().setAttribute("position",grid.attributes.position!).setIndex(grid.index);
    const weights = [0], deltas = new Float32Array(source.vertexCount*8);
    for (let i=2;i<deltas.length;i+=8) deltas[i] = 0.5;
    const geo = new DeformedGeometry(source,{weights,deltas,count:1,node:-1},1), cache = new GpuGeometryCache();
    const mesh = new SkinnedMesh(geo,new MeshBasicMaterial(),null,null), target = new BufferGeometry();
    const ray = new Raycaster(new Vector3(0.012,0.034,3)), surface = new Mesh(target);
    try {
        for (let frame=1;frame<=3;frame++) {
            weights[0] = frame-1; mesh.updateSkin(cache,frame);
            if (frame===3) geo.gpuGeometry(cache).indices.write(Uint32Array.of(1,2,3));
            await geo.readPose(cache,"positions",target);
            expect(ray.intersectObject(surface)[0]!.distance).toBeCloseTo(3-(frame-1)*0.5,5);
            expect(ray.indexBuilds).toBe(frame===1 ? 1 : 0);
            expect(ray.refitTriangles).toBeGreaterThan(0);
        }
        expect(Array.from(target.index!.array.subarray(0,3))).toEqual([1,2,3]);
        const conflict = await geo.readPose(cache,"positions",source).then(()=>false,e=>String(e).includes("NV-GEOMETRY-0001"));
        expect(conflict).toBe(true);
    } finally { cache.dispose(); geo.dispose(); }
});

it("project deformation > changing one submitted corner updates exactly one GPU word and the affected pick leaves", async () => {
    const source = new PlaneGeometry(2,2,160,160), deltas = new Float32Array(source.vertexCount*8);
    const geo = new DeformedGeometry(source,{weights:[0],deltas,count:1,node:-1},1);
    const cache = new GpuGeometryCache(), mesh = new SkinnedMesh(geo,new MeshBasicMaterial(),null,null);
    const target = new BufferGeometry(), surface = new Mesh(target);
    try {
        mesh.updateSkin(cache,1);
        const input = geo.gpuGeometry(cache).indices;
        await geo.readPose(cache,"all",target);
        const dst = cache.getGeometry(target).indices, p = target.attributes.position!, index = target.index!;
        const [a,b,c] = Array.from(index.array.subarray(0,3)) as [number,number,number];
        const ray = new Raycaster(new Vector3((p.getX(a)+p.getX(b)+p.getX(c))/3,(p.getY(a)+p.getY(b)+p.getY(c))/3,3));
        expect(ray.intersectObject(surface).length).toBe(1);
        const guard = index.count-1;
        dst.write(Uint32Array.of(42),guard*4);
        for (const corner of [b,a,b,a]) {
            const before = cache.uploadedBytes, version = index.version;
            input.write(Uint32Array.of(corner));
            await geo.readPose(cache,"all",target);
            expect(index.version).toBe(version+1);
            expect(index.changesSince(version)).toEqual([{start:0,count:1}]);
            expect(cache.getGeometry(target).indices===dst).toBe(true);
            expect(cache.uploadedBytes-before).toBe(4);
            expect(ray.intersectObject(surface).length).toBe(corner===a ? 1 : 0);
            expect(ray.indexBuilds).toBe(0);
            expect(ray.refitTriangles).toBeGreaterThan(0);
            expect(ray.refitTriangles).toBeLessThan(1024);
            expect(new Uint32Array(await dst.read(0,4))[0]).toBe(corner);
        }
        expect(new Uint32Array(await dst.read(guard*4,4))[0]).toBe(42);
    } finally {cache.dispose();geo.dispose();}
});

it("project deformation > streamed disjoint pose edits refit picking and draw buffers without topology hints", async () => {
    const source = new PlaneGeometry(2,2,128,128), weights = [0];
    const deltas = new Float32Array(source.vertexCount*8), ids = new Uint32Array(source.vertexCount);
    source.setAttribute("vertexId", new BufferAttribute(ids,1));
    const colors = new Float32Array(source.vertexCount*4).fill(.5);
    source.setAttribute("color",new BufferAttribute(colors,4));
    for (const row of [16,112]) deltas[(row*129+64)*8+2] = .25;
    const geo = new DeformedGeometry(source,{weights,deltas,count:1,node:-1},1);
    const cache = new GpuGeometryCache(), mesh = new SkinnedMesh(geo,new MeshBasicMaterial(),null,null);
    const target = new BufferGeometry(), surface = new Mesh(target), ray = new Raycaster(new Vector3(0,.75,3));
    try {
        for (const channels of ["positions","all"] as const) for (const f of [0,1,2,3]) {
            weights[0] = Math.min(f,1) - (f===3 ? 1 : 0);
            mesh.updateSkin(cache,f+(channels==="all" ? 5 : 1));
            const before = cache.uploadedBytes, version = target.attributes.position?.version;
            await geo.readPose(cache,channels,target);
            if (f) {
                const positions = target.attributes.position!;
                expect(positions.version).toBe(version! + (f===2 ? 0 : 1));
                expect(positions.changesSince(version!)).toEqual(f===2 ? [] : [16,112].map(row=>({start:row*129+64,count:1})));
            }
            if (channels==="all") expect(target.attributes.color!.getX(source.vertexCount-1)).toBe(.5);
            cache.getGeometry(target);
            const hit = ray.intersectObject(surface)[0]!;
            expect(hit.distance).toBeCloseTo(3-weights[0]!*.25,5);
            if (f) {
                expect(ray.indexBuilds).toBe(0);
                expect(ray.refitTriangles).toBeLessThan(1024);
                expect(cache.uploadedBytes - before).toBe(f===2 ? 0 : 24);
                if (f===2) expect(ray.refitTriangles).toBe(0);
            }
        }
        const color = target.attributes.color!, uv = target.attributes.uv!, normal = target.attributes.normal!;
        color.array[8192*4] = 0; uv.array[8191*2] = -5; normal.array[2] = -1;
        color.markUpdated(8192); uv.markUpdated(8191); normal.markUpdated(0);
        const fresh = (await geo.readPose(cache)).geometry;
        await geo.readPose(cache,"all",target);
        for (const [name,attr] of Object.entries(fresh.attributes)) {
            const bytes = target.attributes[name]!.array;
            expect(bytes.length === attr.array.length && bytes.every((x,i)=>Object.is(x,attr.array[i]))).toBe(true);
        }
    } finally {cache.dispose();geo.dispose();}
});

it("project deformation > sparse view reads retain draw stamps, unselected data and fixed indices", async () => {
    const {scene,camera,mesh,geo,weights} = fixture(0,.25), a = view(), b = view();
    const rejected = (p:Promise<unknown>)=>p.then(()=>false,e=>String(e).includes("NV-GEOMETRY-0001"));
    try {
        a.render(scene,camera);
        const {geometry:target} = await a.readPose(mesh);
        mesh.updateInterval=2; weights[0]=1; mesh.position.z=.5; a.render(scene,camera);
        weights[0]=2; a.render(scene,camera);
        const ranges=[{start:2,count:1},{start:0,count:1}];
        const pending=a.readPoseChannels(mesh,{channels:["position","normal","color"],ranges},target);
        mesh.position.z=-1; b.render(scene,camera);
        const conflict=rejected(b.readPose(mesh,"all",target));
        a.render(scene,camera);
        const next=a.readPoseChannels(mesh);
        const [old,fresh]=await Promise.all([pending,next]);
        expect(await conflict).toBe(true);
        expect(old.skinFrame).toBe(2); expect(old.frame).toBe(3); expect(old.matrixWorld.elements[14]).toBe(.5);
        expect(old.readbackBytes).toBe(80); expect(fresh.readbackBytes).toBe(36);
        expect(old.rangeUploadBytes).toBe(16); expect(fresh.rangeUploadBytes).toBe(0);
        expect((await a.readPosePositions(mesh,1,1)).readbackBytes).toBe(12);
        expect((await a.readPose(mesh,"positions")).readbackBytes).toBe(48);
        expect((await a.readPose(mesh)).readbackBytes).toBe(204);
        expect(fresh.frame).toBe(4); expect(fresh.matrixWorld.elements[14]).toBe(-1);
        expect(fresh.attributes.position![2]).toBe(.5);
        expect(Array.from(target.attributes.position!.array)).toEqual([-4,-4,.25,4,-4,0,0,4,.25]);
        const interrupted=rejected(a.readPoseChannels(mesh,{},target));
        target.attributes.color!.markUpdated(0);
        expect(await interrupted).toBe(true); expect(target.attributes.position!.getZ(0)).toBe(.25);
        target.setAttribute("color",new BufferAttribute(new Uint8Array(12),4,true));
        expect(await rejected(a.readPoseChannels(mesh,{channels:["position","color"]},target))).toBe(true);
        expect(target.attributes.position!.getZ(0)).toBe(.25);
        await a.readPoseChannels(mesh,{},target); expect(target.attributes.position!.getZ(0)).toBe(.5);
        expect(target.attributes.color!.array instanceof Uint8Array).toBe(true);
    } finally {a.dispose();b.dispose();geo.dispose();}
});

it("project deformation > fixed topology ignores direct index edits until a full GPU snapshot", async () => {
    const {mesh,geo}=fixture(), cache=new GpuGeometryCache();
    try {
        mesh.updateSkin(cache,1);
        const {geometry:target}=await geo.readPose(cache), gpu=geo.gpuGeometry(cache);
        gpu.indices.write(Uint32Array.of(2,0,1)); gpu.vertices.write(Float32Array.of(.125,.625),24);
        const update=await geo.readPoseChannels(cache,{channels:["uv"],ranges:[{start:0,count:1}]},target);
        expect(update.readbackBytes).toBe(8); expect(Array.from(target.index!.array)).toEqual([0,1,2]);
        expect(target.attributes.uv!.getY(0)).toBe(.625);
        await geo.readPose(cache,"all",target); expect(Array.from(target.index!.array)).toEqual([2,0,1]);
        expect(target.attributes.uv!.getX(0)).toBe(.125);
    } finally {cache.dispose();geo.dispose();}
});

it("project deformation > drawing streamed poses matches fresh snapshots through color edits and holds", async () => {
    const source = new PlaneGeometry(2,2,96,96), weights = [0];
    const colors = new Float32Array(source.vertexCount*4).fill(1), deltas = new Float32Array(source.vertexCount*8);
    source.setAttribute("color",new BufferAttribute(colors,4));
    for (let i=0;i<source.vertexCount;i++) if (i%97 === 96) deltas[i*8] = .5;
    const geo = new DeformedGeometry(source,{weights,deltas,count:1,node:-1},1);
    const material = new MeshBasicMaterial({vertexColors:true});
    const cache = new GpuGeometryCache(), mesh = new SkinnedMesh(geo,material,null,null);
    const target = new BufferGeometry(), reusable = new Mesh(target,material), scene = new Scene();
    const camera = new PerspectiveCamera(55,1.5,.1,10), r = view();
    camera.position.z = 3; scene.background = new Color(0); r.debugView = "";
    const image = async (object: Mesh) => {
        scene.add(object); r.render(scene,camera); scene.remove(object);
        return linearSceneRgb(r);
    };
    try {
        const width:number[] = [], center:number[] = [];
        for (let f=0;f<4;f++) {
            weights[0] = f===1 || f===2 ? 1 : 0;
            if (f===1) {
                for (let i=40*97;i<56*97;i++) colors[4*i] = .25;
                source.attributes.color!.markUpdated(40*97,16*97);
            }
            mesh.updateSkin(cache,f+1);
            const previous = target.version;
            if (f===0) await geo.readPose(cache,"all",target);
            else {
                const ranges = Array.from({length:97},(_,row)=>({start:row*97+96,count:1}));
                if (f===1) ranges.push({start:40*97,count:16*97});
                const selected = await geo.readPoseChannels(cache,{channels:["position","color"],ranges},target);
                expect(selected.readbackBytes).toBe(28*(f===1 ? 16*97+81 : 97));
            }
            if (f===2) expect(target.version).toBe(previous);
            const fresh = (await geo.readPose(cache)).geometry;
            const actual = await image(reusable), reference = await image(new Mesh(fresh,material));
            expect(actual.every((v,i)=>v===reference[i])).toBe(true);
            center.push(actual[3*(32*96+48)]!);
            width.push(actual.filter((v,i)=>i%3===1 && v>.5).length);
        }
        expect(center).toEqual([1,.25,.25,.25]);
        expect(width[1]!).toBeGreaterThan(width[0]!);
        expect(width[2]).toBe(width[1]); expect(width[3]).toBe(width[0]);
    } finally {r.dispose();cache.dispose();geo.dispose();}
});

it("project deformation > distant moving runs retain per-contact velocity, reject invalid tails and leave gaps static", () => {
    const world = new Physics({autoStep:false,substeps:4});
    try {
        const v = new Float32Array(3*8192), indices:number[] = [], starts = [7,4096,8189];
        for (const [i,k] of starts.entries()) {
            const x = (i-1)*5;
            v.set([x-2,-2,0,x+2,-2,0,x,2,0],3*k);
            indices.push(k,k+1,k+2);
        }
        const floor = world.addBody({shape:"refitMesh",motion:"static",vertices:v,indices,
            rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2]});
        const balls = [-5,0,5].map(x=>world.addBody({shape:"sphere",radius:.2,position:[x,.2,0]}));
        for (let f=0; f<120; ++f) world.step(1/60);
        const initial = floor.updateMesh(v).storageBytes;
        const bad = v.slice(); bad[3*7+2] = .125; bad[bad.length-1] = NaN;
        expect(()=>floor.moveMesh(bad)).toThrow("finite");
        bad.set([3,-2,0],bad.length-3);
        expect(()=>floor.moveMesh(bad)).toThrow("triangle 2");
        expect(floor.updateMesh(v).changedVertices).toBe(0);
        for (let f=1; f<=60; ++f) {
            const h = .15*(1-Math.cos(2*Math.PI*f/60));
            for (const [i,k] of starts.entries()) for (let j=0;j<3;j++) v[3*(k+j)+2]=(i-1)*h;
            const stats = floor.moveMesh(v.subarray(12),4);
            expect(stats.changedVertices).toBe(6);
            expect(stats.storageBytes - initial).toBeLessThan(1024);
            world.step(1/60);
            for (const [i,ball] of balls.entries()) expect(ball.state.position![1]!).toBeCloseTo(.2+(i-1)*h,4);
        }
    } finally {world.dispose();}
});

it("project deformation > many separated single vertices have the same motion budget at different spacings", () => {
    for (const stride of [3,127]) {
        const world = new Physics({autoStep:false,substeps:4});
        try {
            const n = 512, v = new Float32Array(3*65536), indices:number[] = [];
            for (let i=0;i<n;i++) {
                const k = 7+i*stride, x = i*4;
                v.set([x,0,0,x+2,0,0,x,2,0],3*k);
                indices.push(k,k+1,k+2);
            }
            const floor = world.addBody({shape:"refitMesh",motion:"static",vertices:v,indices});
            const initial = floor.updateMesh(v).storageBytes;
            for (let i=0;i<n;i++) v[3*(7+i*stride)+2] = i%2 ? 1 : -1;
            const stats = floor.moveMesh(v.subarray(12),4);
            expect(stats.changedVertices).toBe(n);
            expect(stats.storageBytes-initial).toBeLessThan(n*48);
            world.step(1/60);
            expect(floor.updateMesh(v).changedVertices).toBe(0);
            for (const i of [0,31,32,257,n-1]) {
                const hit = world.raycast([i*4+.5,.5,3],[0,0,-1],6)!;
                expect(hit.distance).toBeCloseTo(i%2 ? 2.5 : 3.5,5);
            }
        } finally {world.dispose();}
    }
});
