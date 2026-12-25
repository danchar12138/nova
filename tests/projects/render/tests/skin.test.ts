import { Animator, BakedGeometry, BoxGeometry, BufferAttribute, DeformedGeometry, EditableMesh, fs, GLTFLoader, GpuGeometryCache, Mesh, MeshBasicMaterial,
    MeshSurfaceSampler, PerspectiveCamera, Physics, Raycaster, Renderer, Scene, Skeleton, Skin, SkinnedMesh, Vector3, subdivideGeometry, auditGeometry, surfaceSkin } from "nova";
import { expect, it } from "nova/test";

function fixture() {
    const views: object[] = [], accessors: object[] = [], bytes: number[] = [];
    function add(array: Float32Array | Uint16Array, size: number, normalized = false) {
        const bufferView = views.length;
        while (bytes.length % 4) bytes.push(0);
        views.push({ buffer: 0, byteOffset: bytes.length, byteLength: array.byteLength });
        bytes.push(...new Uint8Array(array.buffer));
        accessors.push({ bufferView, componentType: array instanceof Float32Array ? 5126 : 5123,
            type: size === 1 ? "SCALAR" : `VEC${size}`, count: array.length / size, normalized });
        return bufferView;
    }
    const repeat = (...v: number[]) => new Uint16Array([...v,...v,...v]);
    const attributes: Record<string,number> = {
        POSITION: add(Float32Array.of(-2,-2,0, 2,-2,0, 0,2,0),3),
        COLOR_0: add(Float32Array.of(1,0,0, 0,1,0, 0,0,1),3),
        JOINTS_0: add(repeat(0,1,2,3),4), WEIGHTS_0: add(repeat(8192,8192,8192,8192),4,true),
        JOINTS_1: add(repeat(4,5,6,300),4), WEIGHTS_1: add(repeat(8192,8192,16381,1),4,true),
        JOINTS_2: add(Uint16Array.of(7,0,0,0, 8,0,0,0, 9,0,0,0),4), WEIGHTS_2: add(repeat(1,0,0,0),4,true),
    };
    const joints = Array.from({length:301},(_,i) => i+1);
    const nodes = [{mesh:0,skin:0},...joints.map((_,i) => ({translation:[0,0,i===300 ? 32768 : i===6 ? 1 : 0]}))];
    const model = {asset:{version:"2.0"}, nodes, scene:0, scenes:[{nodes:[0,...joints]}], skins:[{joints}],
        meshes:[{primitives:[{attributes,indices:add(Uint16Array.of(2,0,1),1)}]}],
        buffers:[{uri:"skin.bin",byteLength:bytes.length}],bufferViews:views,accessors};
    return {attributes,joints,accessors,model,add,load() {
        model.buffers[0]!.byteLength = bytes.length;
        fs.writeFile(".nova/skin.bin",new Uint8Array(bytes));
        fs.writeFile(".nova/skin.gltf",JSON.stringify(model));
        return new GLTFLoader().loadAsync(".nova/skin.gltf");
    }};
}

it("project deformation > three glTF sets survive remap with palette 300, tiny weights, colors, picks and collision", async () => {
    const input = fixture(), result = await input.load(), meshes: SkinnedMesh[] = [];
    result.scene.traverse(o => { if (o instanceof SkinnedMesh) meshes.push(o); });
    const mesh = meshes[0]!, geo = mesh.deformedGeometry, skin = geo.source.bakedSkin!;
    const r = new Renderer({width:64,height:64,present:false,upscaler:"off"}), world = new Physics({autoStep:false});
    const scene = new Scene(), camera = new PerspectiveCamera(60,1,0.1,10);
    scene.add(result.scene); camera.position.z = 3; result.animator!.update(0);
    try {
        r.mode = "raster"; r.antialiasing = "none"; r.render(scene,camera);
        const pixel = await r.inspectPixel(32,32); expect(pixel.objectId).toBe(mesh.id);
        const {geometry} = await r.readPose(mesh), position = geometry.getAttribute("position")!, color = geometry.getAttribute("color")!;
        expect(geo.source.hasAttribute("tangent")).toBe(false);
        expect(geometry.hasAttribute("tangent")).toBe(false);
        const z = (32768+16381)/65535;
        expect(Array.from(skin.offsets)).toEqual([0,9,18,27]);
        for (let i=0; i<3; i++) {
            const original = position.getY(i)>0 ? 2 : position.getX(i)>0 ? 1 : 0;
            expect(skin.joints[i*9+7]).toBe(300); expect(skin.joints[i*9+8]).toBe(7+original);
            expect(skin.weights[i*9+7]).toBe(Math.fround(1/65535));
            expect(color.array[i*4+original]).toBe(1); expect(position.getZ(i)).toBeCloseTo(z,6);
        }
        const hit = new MeshSurfaceSampler(geometry).sample(0,0.25,0.5);
        expect(hit.point.z).toBeCloseTo(z,6);
        const picked = new Raycaster(new Vector3(0,0,3)).intersectObject(new Mesh(geometry))[0]!;
        expect(picked.distance).toBeCloseTo(3-z,5);
        world.addBody(EditableMesh.fromGeometry(geometry,{allowBoundary:true}).toStaticMesh());
        const distance = world.raycast([0,0,3],[0,0,-1],6)!.distance;
        expect(distance).toBeCloseTo(3-z,5);
        fs.writeFile(".nova/skin-result.json",JSON.stringify({z,actual:position.getZ(0),sample:hit.point.z,pick:picked.distance,distance,joints:Array.from(skin.joints)}));
    } finally { world.dispose(); r.dispose(); geo.dispose(); result.animator!.dispose(); result.skeleton!.dispose(); }
});

it("project deformation > edited glTF bind mesh retains tiny and disjoint influences on GPU after refinement", async () => {
    const input = fixture(), result = await input.load(), meshes: SkinnedMesh[] = [];
    result.scene.traverse(o => { if (o instanceof SkinnedMesh) meshes.push(o); });
    const original = meshes[0]!, cache = new GpuGeometryCache();
    const g = subdivideGeometry(original.deformedGeometry.source,{levels:3});
    const geo = new DeformedGeometry(g), mesh = new SkinnedMesh(geo,original.material,result.animator,original.skin);
    const z = (32768+16381)/65535;
    try {
        const sample = new MeshSurfaceSampler(g).sample(0.45,0.32,0.41);
        const weights = surfaceSkin(sample);
        expect(weights.size).toBe(11);
        expect(weights.get(300)!).toBeCloseTo(1/65535,9);
        expect(auditGeometry(geo).source).toBe("bindPose");
        expect(auditGeometry(geo).vertices).toBe(45);
        result.animator!.update(0);
        mesh.updateSkin(cache,1);
        const gpu = geo.skinInputs!;
        for (const frame of [1,2,3]) {
            if (frame > 1) {
                const p = g.attributes.position;
                p.setXYZ(0,p.getX(0),p.getY(0),frame); p.markUpdated(0);
                mesh.updateInterval = 10;
                expect(mesh.updateSkin(cache,frame)).toBe(true);
                expect(geo.skinInputs === gpu && !gpu.disposed).toBe(true);
            }
            const {geometry} = await geo.readPose(cache);
            const p = geometry.attributes.position;
            for (let i = 0; i < g.vertexCount; i++) {
                expect(p.getZ(i)).toBeCloseTo(z + g.attributes.position.getZ(i),5);
                expect(p.getX(i)).toBeCloseTo(g.attributes.position.getX(i),5);
                expect(geometry.attributes.color.getY(i)).toBeCloseTo(g.attributes.color.getY(i),5);
            }
        }
    } finally { cache.dispose(); geo.dispose(); original.deformedGeometry.dispose(); result.animator!.dispose(); result.skeleton!.dispose(); }
});

it("project deformation > cut and refined skin stays closed through motion, picking and collision", async () => {
    function solid(g: BoxGeometry) {
        const offsets = [0], joints: number[] = [], weights: number[] = [];
        for (let i = 0; i < g.vertexCount; i++) {
            const t = (g.attributes.position.getX(i)+1)/2;
            joints.push(...(i%2 ? [0,1] : [1,0])); weights.push(...(i%2 ? [1-t,t] : [t,1-t]));
            offsets.push(joints.length);
        }
        return EditableMesh.fromGeometry(g.setSkin(offsets,joints,weights),{polygons:true});
    }
    const cut = solid(new BoxGeometry(2,2,2)).boolean(solid(new BoxGeometry(0.5,0.75,4)),"subtract");
    const g = subdivideGeometry(cut.toGeometry(),{levels:2}), geo = new DeformedGeometry(g);
    const color = new Float32Array(g.vertexCount*3); color.set([-0.25,1.5,0.5]);
    g.setAttribute("color",new BufferAttribute(color,3));
    const rig = new Skeleton(["a","b"],[-1,-1],[0,0,0,0,0,0,1,1,1,1, 0,0,0,0,0,0,1,1,1,1]);
    const identity = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], animator = new Animator(rig);
    const mesh = new SkinnedMesh(geo,new MeshBasicMaterial(),animator,new Skin(rig,[0,1],new Float32Array([...identity,...identity])));
    const cache = new GpuGeometryCache();
    animator.update(0);
    try {
        for (const [frame,dz] of [1,-2,0.125].entries()) {
            const local = animator.readLocal(); local[12] = dz; animator.writeLocal(local);
            mesh.updateSkin(cache,frame+1);
            const {geometry} = await geo.readPose(cache), p = geometry.attributes.position, base = g.attributes.position;
            for (let i = 0; i < g.vertexCount; i++) {
                expect(p.getZ(i)).toBeCloseTo(base.getZ(i) + dz*(base.getX(i)+1)/2,5);
            }
            expect(geometry.attributes.color.getX(0)).toBe(-0.25);
            expect(geometry.attributes.color.getY(0)).toBe(1.5);
            expect(geometry.attributes.sourceMesh.array === g.attributes.sourceMesh.array).toBe(false);
            expect(Array.from(geometry.attributes.sourceMesh.array)).toEqual(Array.from(g.attributes.sourceMesh.array));
            const partial = await geo.readPose(cache,"positions");
            expect(partial.frame).toBe(frame+1);
            expect(Object.keys(partial.geometry.attributes).sort()).toEqual(["position","vertexId"]);
            expect(Array.from(partial.geometry.attributes.position.array)).toEqual(Array.from(p.array));
            expect(EditableMesh.fromGeometry(geometry).isClosed).toBe(true);
            const posed = EditableMesh.fromGeometry(partial.geometry);
            expect(posed.isClosed).toBe(true);
            const world = new Physics({autoStep:false});
            try {
                world.addBody(posed.toStaticMesh());
                const target = new Mesh(partial.geometry);
                for (const x of [-0.6,0,0.6]) {
                    const hit = new Raycaster(new Vector3(x,0.1,4)).intersectObject(target)[0];
                    const contact = world.raycast([x,0.1,4],[0,0,-1],8);
                    if (!x) { expect(!hit && !contact).toBe(true); continue; }
                    expect(hit!.distance).toBeCloseTo(3-dz*(x+1)/2,5);
                    expect(contact!.distance).toBeCloseTo(hit!.distance,5);
                }
            } finally { world.dispose(); }
        }
        const previous = geo.skinInputs!;
        g.clearSkin();
        expect(()=>mesh.updateSkin(cache,4)).toThrow("setSkin");
        expect(previous.disposed).toBe(true);
    } finally { cache.dispose(); geo.dispose(); animator.dispose(); rig.dispose(); }
});

it("project deformation > rejects missing sets, malformed sparse weights, zero sum and short palettes at import", async () => {
    for (const issue of ["WEIGHTS_1", "JOINTS_1", "WEIGHTS_2", "zero total", "301 joints", "inverseBindMatrices"]) {
        const f = fixture();
        if (issue === "301 joints") f.joints.pop();
        else if (issue === "inverseBindMatrices") Object.assign(f.model.skins[0]!,{inverseBindMatrices:0});
        else if (issue === "WEIGHTS_2") Object.assign(f.accessors[f.attributes.WEIGHTS_2!]!,{sparse:{}});
        else if (issue === "zero total") {
            for (let i=0;i<3;i++) Reflect.deleteProperty(f.accessors[f.attributes[`WEIGHTS_${i}`]!]!,"bufferView");
        } else delete f.attributes[issue];
        let reason = "";
        try { await f.load(); } catch (e) { reason = String(e); }
        expect(reason.includes(issue)).toBe(true);
    }
});

it("project deformation > manual weights replace cached poses and preserve normals and mirrored handedness", async () => {
    const vertices = new Float32Array(48), a = Math.SQRT1_2;
    for(let i=0;i<3;i++) vertices.set([i,0,0,a,a,0,0,0,a,-a,0,1],i*16);
    const source = new BakedGeometry(vertices,Uint32Array.of(0,1,2),[0,0,0],[2,0,0]);
    const geo = new DeformedGeometry(source,null,0), cache = new GpuGeometryCache();
    const rig = new Skeleton(["a","b"],[-1,-1],[0,0,0,0,0,0,1,2,1,1, 0,0,1,0,0,0,1,-2,1,1]);
    const identity = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], animator = new Animator(rig);
    const mesh = new SkinnedMesh(geo,new MeshBasicMaterial(),animator,new Skin(rig,[0,1],new Float32Array([...identity,...identity])));
    animator.update(0);
    try {
        expect(()=>mesh.updateSkin(cache)).toThrow("setSkin");
        expect(()=>source.setSkin([0,1,1,3],[0,0,1],[1,1,1])).toThrow("vertex 1");
        expect(()=>source.setSkin([0,1,2,3],[0,0,1],[1,-1,1])).toThrow("weight");
        expect(()=>source.setSkin([0,1,2,3],[0,0,1],[1,NaN,1])).toThrow("weight");
        source.setSkin([0,1,2,3],[0,0,2],[1,1,1]);
        expect(()=>mesh.updateSkin(cache)).toThrow("3");
        for (const joint of [0,1]) {
            source.setSkin([0,1,2,3],[joint,joint,joint],[3,2,1]);
            mesh.updateSkin(cache,joint+1);
            const {geometry} = await geo.readPose(cache), sign = joint ? -1 : 1;
            const normal = geometry.getAttribute("normal")!, tangent = geometry.getAttribute("tangent")!;
            expect(geometry.getAttribute("position")!.getZ(1)).toBe(joint);
            expect(normal.getX(0)).toBeCloseTo(sign/Math.sqrt(5),5);
            expect(normal.getY(0)).toBeCloseTo(2/Math.sqrt(5),5);
            expect(tangent.array[3]).toBe(sign);
            expect(normal.getX(0)*tangent.getX(0)+normal.getY(0)*tangent.getY(0)).toBeCloseTo(0,5);
        }
    } finally { cache.dispose(); geo.dispose(); animator.dispose(); rig.dispose(); }
});

it("project deformation > sparse overrides compose across indices, morphs, color and normalized joint weights", async () => {
    const f = fixture(), meshData = f.model.meshes[0]!, prim = meshData.primitives[0]!;
    const patch = (id: number, ids: number[], data: Float32Array | Uint16Array, zero = false) => {
        const a = f.accessors[id]!;
        if (zero) Reflect.deleteProperty(a,"bufferView");
        const sparse = {count:ids.length, indices:{bufferView:f.add(Uint16Array.of(99,...ids),1),byteOffset:2,componentType:5123},
            values:{bufferView:f.add(data,1)}};
        Object.assign(a,{sparse});
    };
    // Sparse triangle indices [2,0,1] reorder vertices. The third vertex gets a Z delta from a zero base.
    patch(prim.indices,[0,2],Uint16Array.of(2,1),true);
    const delta = f.add(new Float32Array(9),3);
    patch(delta,[2],Float32Array.of(0,0,0.5),true);
    Object.assign(prim,{targets:[{POSITION:delta}]}); Object.assign(meshData,{weights:[0.5]});
    patch(f.attributes.COLOR_0!,[1],Float32Array.of(1,1,0));
    patch(f.attributes.JOINTS_1!,[0],Uint16Array.of(4,5,6,10));
    patch(f.attributes.WEIGHTS_1!,[1],Uint16Array.of(8192,8192,16380,2));
    const result = await f.load(), cache = new GpuGeometryCache(), meshes: SkinnedMesh[] = [];
    result.scene.traverse(o => { if (o instanceof SkinnedMesh) meshes.push(o); });
    const mesh = meshes[0]!, geo = mesh.deformedGeometry;
    try {
        result.animator!.update(0); mesh.updateSkin(cache,1);
        const {geometry} = await geo.readPose(cache), p = geometry.getAttribute("position")!, c = geometry.getAttribute("color")!;
        expect(p.count).toBe(3);
        for (let i=0;i<3;i++) {
            const x = p.getX(i);
            const expected = x<0 ? 16381/65535 : x>0 ? (16380+65536)/65535 : (16381+32768)/65535+0.25;
            expect(p.getZ(i)).toBeCloseTo(expected,6);
            if(x>0) expect([c.getX(i),c.getY(i),c.getZ(i)]).toEqual([1,1,0]);
        }
        fs.writeFile(".nova/sparse-result.json",JSON.stringify(Array.from(p.array)));
    } finally { cache.dispose(); geo.dispose(); result.animator!.dispose(); result.skeleton!.dispose(); }
});

it("project deformation > malformed sparse data never substitutes unpatched values", async () => {
    for (const ids of [[1,1],[2,0],[0,3],[0,1]]) {
        const f = fixture();
        const sparse = {count:2,indices:{bufferView:f.add(Uint16Array.from(ids),1),componentType:5123},
            values:{bufferView:f.add(new Float32Array(ids[1] === 1 && ids[0] === 0 ? 5 : 6),3)}};
        Object.assign(f.accessors[f.attributes.POSITION!]!,{sparse});
        let reason = "";
        try { await f.load(); } catch (e) { reason = String(e); }
        expect(reason.includes("accessor 0")).toBe(true);
    }
});
