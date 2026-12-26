import { BufferAttribute, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, PlaneGeometry, Raycaster, Vector3 } from "nova";
import { expect, it } from "nova/test";

function compare(target: Mesh, x: number, y: number, dx = 0) {
    const ray = new Raycaster(new Vector3(x,y,3), new Vector3(dx,0,-1).normalize());
    const run = () => ray.intersectObject(target).map(h => [h.distance,h.faceIndex,h.instanceKey,h.barycentric,h.uv]);
    const hits = run(), tests = ray.triangleTests;
    ray.useTriangleBounds = false;
    expect(hits).toEqual(run());
    return { hits, tests, total: ray.triangleTests };
}

it("ray bounds > indexed and flat faces retain edge ties, last partial group and transformed instance identities", () => {
    const plane = new PlaneGeometry(2,2,33,37);
    for (const g of [plane,plane.toNonIndexed()]) {
        const mesh = new InstancedMesh(g,new MeshBasicMaterial({side:DoubleSide}),2);
        mesh.setInstanceKeys([91,73]);
        mesh.setMatrixAt(1,new Matrix4().makeTranslation(0,0,-1));
        const center = compare(mesh,0,0);
        expect(center.hits.map(h => h[0])).toEqual([3,3,4,4]);
        expect(center.hits.map(h => h[2])).toEqual([91,91,73,73]);
        expect(center.tests).toBeLessThan(center.total / 2);
        expect(center.total).toBe(2 * 2 * 33 * 37);
        expect(compare(mesh,0.993,-0.996).hits.length).toBe(2);
        mesh.rotation.y = 0.27; mesh.scale.set(-1.2,0.7,0.5);
        for (let i = -12; i <= 12; i++) compare(mesh,i/12,Math.sin(i)*0.6,0.05);
    }
});

it("ray bounds > refreshed after sparse position and index edits, replacement and changes to query roots", () => {
    const g = new PlaneGeometry(2,2,32,32), mesh = new Mesh(g,new MeshBasicMaterial({side:DoubleSide}));
    const x = 0.733, y = -0.61;
    expect(compare(mesh,x,y).hits.length).toBe(1);
    const p = g.attributes.position, idx = g.index!;
    const first = idx.array.slice(0,3);
    p.setXYZ(first[0],0.65,-0.7,1).setXYZ(first[1],0.85,-0.7,1).setXYZ(first[2],0.75,-0.5,1);
    p.markUpdated(0,Math.max(...first)+1);
    const moved = compare(mesh,x,y);
    expect(moved.hits[0]![0]).toBe(2);
    idx.array.set(first,384); idx.markUpdated(384,3);
    const edited = compare(mesh,x,y);
    expect(edited.hits.length).toBe(moved.hits.length+1);
    g.setAttribute("position",new BufferAttribute(new Float32Array(p.array).fill(0),3));
    expect(compare(mesh,x,y).hits.length).toBe(0);
    g.setAttribute("position",p);
    const ray = new Raycaster(new Vector3(x,y,3));
    expect(ray.intersectObjects([mesh,mesh]).length).toBe(edited.hits.length*2);
    expect(ray.triangleTests).toBe(edited.tests*2);
    ray.intersectObjects([]); expect(ray.triangleTests).toBe(0);
});

function shuffledPlane() {
    const g = new PlaneGeometry(2,2,65,63), index = g.index!, original = index.array.slice();
    for (let i = 0; i < index.count / 3; i++) {
        const j = 3 * ((i * 4093) % (index.count / 3));
        index.array.set(original.subarray(j,j+3),3*i);
    }
    index.needsUpdate = true;
    return g;
}

it("ray bounds > shuffled indexed and flat faces preserve equal-depth order across instances, roots and existing hits", () => {
    const plane = shuffledPlane(), original = plane.index!.array.slice();
    for (const g of [plane, plane.toNonIndexed()]) {
        g.setAttribute("faceId",new BufferAttribute(new Uint32Array(g.vertexCount).fill(811),1));
        g.setAttribute("materialId",new BufferAttribute(new Uint32Array(g.vertexCount).fill(14),1));
        const mesh = new InstancedMesh(g,new MeshBasicMaterial({side:DoubleSide}),2);
        mesh.setInstanceKeys([31,7]);
        const other = new Mesh(g,mesh.material);
        const ray = new Raycaster(new Vector3(0,0,3));
        const run = () => ray.intersectObjects([mesh,other,mesh],true,ray.intersectObject(other))
            .map(h=>[h.distance,h.object===mesh,h.instanceKey,h.faceIndex,h.face.a,h.face.b,h.face.c,h.barycentric,h.uv,h.faceId,h.materialId,h.geometryVersion]);
        expect(Raycaster.prepareBounds(g)).toBeGreaterThan(0);
        const hits = run();
        expect(hits.length).toBe(12);
        expect(ray.triangleTests).toBeLessThan(g.indexCount / 3);
        expect(ray.boundsTests).toBeGreaterThan(0);
        expect(ray.indexBuilds).toBe(0);
        expect(ray.refitTriangles).toBe(0);
        ray.useTriangleBounds = false;
        expect(run()).toEqual(hits);
        expect(ray.boundsTests).toBe(0);
        expect(ray.triangleTests).toBe(5*g.indexCount/3);
        Raycaster.releaseBounds(g);
        ray.useTriangleBounds = true;
        ray.intersectObject(mesh);
        expect(ray.indexBuilds).toBe(1);
        expect(ray.refitTriangles).toBe(g.indexCount/3);
        expect(Array.from(plane.index!.array)).toEqual(Array.from(original));
    }
    expect(Raycaster.prepareBounds(new PlaneGeometry())).toBe(0);
});

it("ray bounds > shared cache refits edited leaves, skips unrelated streams and survives missed edits and pose swaps", () => {
    const plane = shuffledPlane();
    for (const g of [plane,plane.toNonIndexed()]) {
        const mesh = new Mesh(g,new MeshBasicMaterial({side:DoubleSide})), p = g.attributes.position;
        const ray = new Raycaster(new Vector3(0.013,-0.17,3)), total = g.indexCount/3;
        const check = () => {
            const hits = ray.intersectObject(mesh);
            const reference = new Raycaster(ray.ray.origin.clone());
            reference.useTriangleBounds = false;
            const extract = (r: typeof hits) => r.map(h=>[h.faceIndex,h.distance,h.barycentric,h.uv]);
            expect(extract(hits)).toEqual(extract(reference.intersectObject(mesh)));
        };
        Raycaster.prepareBounds(g);
        g.attributes.uv.markUpdated(0);
        g.setAttribute("normal",g.attributes.normal.clone());
        check(); expect(ray.refitTriangles).toBe(0);
        const v = g.index ? g.index.getX(0) : 0;
        p.setXYZ(v,0.8,-0.7,1); p.markUpdated(v); p.markUpdated(v);
        check(); expect(ray.refitTriangles).toBeGreaterThan(0); expect(ray.refitTriangles).toBeLessThan(total/2);
        const another = new Raycaster(ray.ray.origin.clone());
        another.intersectObject(mesh); expect(another.refitTriangles).toBe(0);
        for (let i=0;i<33;i++) p.setXYZ(i,p.getX(i),p.getY(i),.3).markUpdated(i);
        check(); expect(ray.refitTriangles).toBeGreaterThan(0); expect(ray.refitTriangles).toBeLessThan(total/2);
        expect(ray.indexBuilds).toBe(0);
        for (let i=0;i<p.count;i++) p.setXYZ(i,-p.getX(i),p.getY(i),p.getZ(i));
        g.setAttribute("position",p);
        check(); expect(ray.refitTriangles).toBe(total); expect(ray.indexBuilds).toBe(0);
        g.setAttribute("position",p.clone());
        check(); expect(ray.refitTriangles).toBe(total); expect(ray.indexBuilds).toBe(0);
        if (g.index) {
            const idx = g.index;
            idx.array.copyWithin(0,3,6); idx.markUpdated(0,3);
            check(); expect(ray.indexBuilds).toBe(0); expect(ray.refitTriangles).toBeLessThan(total);
            g.setIndex(idx.clone()); check(); expect(ray.indexBuilds).toBe(1);
        }
        g.version++; g.attributes.uv.markUpdated(4);
        check(); expect(ray.indexBuilds).toBe(1);
        Raycaster.prepareBounds(g,true); check(); expect(ray.refitTriangles).toBe(0);
        ray.intersectObjects([]);
        expect([ray.triangleTests,ray.boundsTests,ray.refitTriangles,ray.indexBuilds]).toEqual([0,0,0,0]);
    }
});

it("ray bounds > folded and collapsed poses retain all hit layers through refit and regrouping", () => {
    const g = shuffledPlane(), mesh = new Mesh(g,new MeshBasicMaterial({side:DoubleSide}));
    const p = g.attributes.position, source = p.clone();
    Raycaster.prepareBounds(g);
    for (const amplitude of [1,0,0.8]) {
        for (let i=0;i<p.count;i++) {
            const a = source.getX(i)*13;
            p.setXYZ(i,amplitude*Math.sin(a),source.getY(i),0.3*Math.cos(a));
        }
        p.needsUpdate = true;
        const before = compare(mesh,0.17,-0.18,0.02);
        if (amplitude) expect(before.hits.length).toBeGreaterThan(4);
        else expect(before.hits.length).toBe(0);
        Raycaster.prepareBounds(g,true);
        expect(compare(mesh,0.17,-0.18,0.02).hits).toEqual(before.hits);
    }
});

it("ray bounds > scene preparation is lazy, deduplicates shared geometry and can stop before an expensive branch", () => {
    const scene = new Group(), shared = shuffledPlane(), other = shuffledPlane().toNonIndexed();
    const hidden = new Mesh(shared), branch = new Group();
    hidden.visible = false; branch.add(new Mesh(shared),new Mesh(other)); scene.add(hidden,branch);
    const work = Raycaster.prepareScene(scene);
    expect(shared.boundingSphere).toBeNull();
    const first = work.next();
    if (first.done) throw Error("missing shared mesh");
    expect(first.value.geometry.id).toBe(shared.id);
    expect(first.value.bytes).toBeGreaterThan(0);
    expect(other.boundingSphere).toBeNull();
    work.return();
    expect(work.next().done).toBe(true);
    const ray = new Raycaster(new Vector3(.14,.23,3));
    expect(ray.intersectObject(scene).length).toBe(2);
    expect(ray.indexBuilds).toBe(1);
    const built = Array.from(Raycaster.prepareScene(scene));
    expect(built.map(v=>v.geometry.id)).toEqual([shared.id,other.id]);
    expect(built[0]!.bytes).toBe(first.value.bytes);
    shared.attributes.position.markUpdated(0); ray.intersectObject(scene);
    expect(ray.indexBuilds).toBe(0); expect(ray.refitTriangles).toBeGreaterThan(0);
});

it("ray bounds > contiguous flat leaf boundaries, sparse shared edits, trailing vertices and full pose replacement", () => {
    const g = new PlaneGeometry(2,2,64,33).toNonIndexed(), mesh = new Mesh(g,new MeshBasicMaterial({side:DoubleSide}));
    const old = g.attributes.position;
    const packed = new Float32Array(old.array.length+7);
    const values = packed.subarray(4); values.set(old.array); packed.fill(100,0,4);
    const p = new BufferAttribute(values,3);
    g.deleteAttribute("uv"); g.setAttribute("position",p);
    const ray = new Raycaster(new Vector3(.731,-.61,3));
    const bytes = Raycaster.prepareBounds(g);
    expect(bytes).toBeLessThan(p.count*2);
    const check = () => {
        const hits = ray.intersectObject(mesh).map(h=>[h.distance,h.faceIndex]);
        const scan = new Raycaster(ray.ray.origin.clone()); scan.useTriangleBounds = false;
        expect(hits).toEqual(scan.intersectObject(mesh).map(h=>[h.distance,h.faceIndex]));
        expect(ray.indexBuilds).toBe(0);
        return hits;
    };
    const original = check();
    for (const first of [45,48,p.count-4]) {
        p.setXYZ(first,.65,-.7,1).setXYZ(first+1,.85,-.7,1).setXYZ(first+2,.75,-.5,1);
    }
    p.markUpdated(45,6); p.markUpdated(p.count-4,4);
    expect(check().length).toBe(original.length+3);
    expect(ray.refitTriangles).toBeLessThan(100);
    p.markUpdated(p.count-1); check(); expect(ray.refitTriangles).toBe(0);
    values.set(old.array); p.needsUpdate = true;
    expect(check()).toEqual(original);
    expect(ray.refitTriangles).toBe(old.count/3);
    g.setAttribute("position",p.clone()); expect(check()).toEqual(original);
    expect(ray.refitTriangles).toBe(old.count/3);
});

it("ray bounds > rewired leaves follow new vertex dependencies and recover from bad indices and missed edits", () => {
    const g = new PlaneGeometry(2,2,64,64), idx = g.index!, pos = g.attributes.position;
    const target = new Mesh(g,new MeshBasicMaterial({side:DoubleSide})), ray = new Raycaster(new Vector3(.75,-.61,3));
    const check = () => {
        const hits = ray.intersectObject(target).map(h=>[h.faceIndex,h.distance,h.barycentric]);
        const ref = new Raycaster(ray.ray.origin.clone()); ref.useTriangleBounds = false;
        expect(hits).toEqual(ref.intersectObject(target).map(h=>[h.faceIndex,h.distance,h.barycentric]));
        return hits;
    };
    check();
    const vertices = [pos.count-3,pos.count-2,pos.count-1];
    idx.array.set(vertices); idx.markUpdated(0,2); idx.markUpdated(2);
    check(); expect(ray.indexBuilds).toBe(0); expect(ray.refitTriangles).toBe(64);
    pos.setXYZ(vertices[0],.65,-.7,1).setXYZ(vertices[1],.85,-.7,1).setXYZ(vertices[2],.75,-.5,1);
    pos.markUpdated(vertices[0],3);
    expect(check()[0]![0]).toBe(0);
    idx.array[1] = pos.count; idx.markUpdated(1);
    expect(()=>ray.intersectObject(target)).toThrow("index");
    idx.array[1] = vertices[1]; idx.markUpdated(1);
    expect(check()[0]![0]).toBe(0);
    for (let i=0;i<33;i++) idx.markUpdated(i);
    expect(check()[0]![0]).toBe(0);
    expect(ray.indexBuilds).toBe(0); expect(ray.refitTriangles).toBeGreaterThan(0);
    expect(ray.refitTriangles).toBeLessThan(g.indexCount/6);
    idx.markUpdated(0,idx.count); check(); expect(ray.indexBuilds).toBe(1);
});

it("ray bounds > batches preserve global grouping, exact spheres, tie order and sparse refits", () => {
    const wide = shuffledPlane(), source = wide.attributes.position;
    const xyzw = new Float32Array(4*source.count);
    for (let i = 0; i < source.count; i++) xyzw.set([source.getX(i),source.getY(i),source.getZ(i),1000],4*i);
    wide.setAttribute("position",new BufferAttribute(xyzw,4));
    const grid = shuffledPlane();
    for (const g of [wide,grid,grid.toNonIndexed(),new PlaneGeometry(2,2,65,63).toNonIndexed()]) {
        const mesh = new Mesh(g), ray = new Raycaster(new Vector3(0,0,3));
        const bytes = Raycaster.prepareBounds(g), sphere = g.boundingSphere!.clone();
        expect(sphere.radius).toBeLessThan(1.5);
        const reference = [compare(mesh,0,0),compare(mesh,-.56,.79,.04)];
        g.boundingBox = g.boundingSphere = null; Raycaster.releaseBounds(g);
        const steps = Array.from(Raycaster.prepareScene(new Group().add(mesh,new Mesh(g)),513));
        expect(steps.length).toBeGreaterThan(5);
        expect(steps.slice(0,-1).every(step=>step.bytes===0 && step.phase!=="ready")).toBe(true);
        expect(steps[steps.length-1]!.phase).toBe("ready");
        expect(steps[steps.length-1]!.bytes).toBe(bytes);
        expect(g.boundingSphere).toEqual(sphere);
        ray.intersectObject(mesh); expect(ray.indexBuilds).toBe(0); expect(ray.refitTriangles).toBe(0);
        expect([compare(mesh,0,0),compare(mesh,-.56,.79,.04)]).toEqual(reference);
        expect(Array.from(Raycaster.prepareScene(mesh,64)).length).toBe(1);
        const v = g.index?.array[0] ?? 0;
        g.attributes.position.setXYZ(v,.34,.64,1).markUpdated(v);
        ray.intersectObject(mesh); expect(ray.indexBuilds).toBe(0);
        expect(ray.refitTriangles).toBeGreaterThan(0); expect(ray.refitTriangles).toBeLessThan(1024);
        compare(mesh,.32,.63);
        if (g.index) {
            g.index.array.set([0,1,2]); g.index.markUpdated(0,3);
            ray.intersectObject(mesh); expect(ray.indexBuilds).toBe(0); expect(ray.refitTriangles).toBe(64);
            compare(mesh,.32,.63);
        }
    }
});

it("ray bounds > cancel, release, concurrent queries and revisions cannot publish a stale candidate", () => {
    const g = shuffledPlane().toNonIndexed(), mesh = new Mesh(g), ray = new Raycaster(new Vector3(.22,.13,3));
    const work = Raycaster.prepareScene(mesh,512);
    expect(work.next().value?.phase).toBe("sphere");
    work.return(); expect(g.boundingSphere).toBeNull(); expect(g.boundingBox).toBeNull();
    for (const action of ["move","replace","release","pick","compete","cancel"]) {
        Raycaster.releaseBounds(g);
        const task = Raycaster.prepareScene(mesh,512);
        for (const step of task) {
            if (step.phase !== "links") continue;
            if (action === "move") g.attributes.position.setXYZ(0,.4,.4,.5).markUpdated(0);
            if (action === "replace") g.setAttribute("position",g.attributes.position.clone());
            if (action === "release") Raycaster.releaseBounds(g);
            if (action === "pick") { ray.intersectObject(mesh); expect(ray.indexBuilds).toBe(1); }
            if (action === "compete") Array.from(Raycaster.prepareScene(mesh,1024));
            if (action === "cancel") task.return();
            else expect(task.next().value?.phase).toBe("invalidated");
            break;
        }
        expect(task.next().done).toBe(true);
        ray.intersectObject(mesh);
        expect(ray.indexBuilds).toBe(action === "pick" || action === "compete" ? 0 : 1);
        compare(mesh,.22,.13);
    }
});

it("ray bounds > invalid budgets, bad corners, topology replacement and retries are observable", () => {
    const g = shuffledPlane(), mesh = new Mesh(g);
    for (const n of [0,-1,.5,Infinity,NaN]) expect(()=>Raycaster.prepareScene(mesh,n).next()).toThrow("positive");
    const index = g.index!, bad = Float32Array.from(index.array);
    bad[bad.length-1] = 0.75;
    g.setIndex(new BufferAttribute(bad,1));
    expect(()=>Array.from(Raycaster.prepareScene(mesh,500))).toThrow("index");
    g.setIndex(index);
    for (const change of [()=>index.markUpdated(1),()=>g.setIndex(index.clone())]) {
        const work = Raycaster.prepareScene(mesh,256);
        for (const step of work) {
            if (step.phase !== "sort") continue;
            change(); expect(work.next().value?.phase).toBe("invalidated"); break;
        }
        expect(work.next().done).toBe(true);
    }
    const retry = Array.from(Raycaster.prepareScene(mesh,256));
    expect(retry[retry.length-1]!.bytes).toBeGreaterThan(0);
    g.setIndex(g.index!.clone());
    const replacement = Array.from(Raycaster.prepareScene(mesh,256));
    expect(replacement.length).toBeGreaterThan(5);
    expect(replacement[replacement.length-1]!.bytes).toBe(retry[retry.length-1]!.bytes);
    compare(mesh,0,0);
});
