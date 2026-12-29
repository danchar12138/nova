import { BakedGeometry, BufferGeometry, EditableMesh, GLTFLoader, Mesh, MeshBasicMaterial, PlaneGeometry, SkinnedMesh, reloadAsset } from "nova";
import { writeFile } from "nova/fs";
import { describe, expect, it } from "nova/test";

function input(name: string, bin = name, rig?: "skin" | "morph") {
    const url = `.nova/${name}.gltf`, path = `.nova/${bin}.bin`;
    const values = new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,1, 0,0,1, 0,0,1, 1,0,0,0, 1,0,0,0, 1,0,0,0, 0,0,0]);
    writeFile(path, values);
    const skin = rig === "skin", morph = rig === "morph";
    const primitive = {
        attributes: skin ? {POSITION:0,JOINTS_0:3,WEIGHTS_0:2} : {POSITION:0},
        targets: morph ? [{POSITION:1}] : undefined,
    };
    writeFile(url, JSON.stringify({
        asset:{version:"2.0"}, scene:0, scenes:[{nodes:[0,1]}],
        nodes:rig ? [{mesh:0,skin:skin ? 0 : undefined},{name:"joint"}] : [{mesh:0},{mesh:0,translation:[0,0,1]}],
        skins:skin ? [{joints:[1]}] : undefined,
        meshes:[{name:"shared",primitives:rig ? [primitive] : [primitive,{...primitive,material:0}],weights:morph ? [1] : undefined}],
        materials:[{name:"slot"}], buffers:[{uri:`${bin}.bin`,byteLength:values.byteLength}],
        bufferViews:[{buffer:0,byteLength:values.byteLength}],
        accessors:[0,36,72,120].map((byteOffset,i) => ({bufferView:0,byteOffset,count:3,type:i<2 ? "VEC3" : "VEC4",componentType:i===3 ? 5121 : 5126})),
    }));
    return {url,path};
}

describe("glTF assembly", () => {
    it("inspects before instancing, substitutes once per primitive and retries without reading or watching the file", () => {
        const {url,path} = input("prepared"), loader = new GLTFLoader(), material = new MeshBasicMaterial();
        const source = loader.prepare(url);
        expect(source.dependencies).toEqual([path]);
        expect(source.primitives.map(p => [p.meshIndex,p.primitiveIndex,p.materialIndex,p.geometry.vertexCount])).toEqual([[0,0,-1,3],[0,1,0,3]]);
        const [a,b] = source.primitives;
        const ids = EditableMesh.positionIds(a.geometry);
        expect(Array.from(ids)).toEqual([0,1,2]);
        expect(a.geometry.index).toBeNull();
        writeFile(url,"incomplete");
        expect(reloadAsset(path)).toEqual([]);
        expect(() => source.assemble(() => ({geometry:new BufferGeometry()}))).toThrow("mesh 0 primitive 0");
        const invalid = new PlaneGeometry().setIndex([0,1,100]);
        expect(() => source.assemble(p => p === b ? {geometry:invalid} : null)).toThrow("primitive 1: invalidIndex");
        const sheet = EditableMesh.fromGeometry(a.geometry,{allowBoundary:true,vertexIds:ids});
        sheet.extrudeFace(0,0.2);
        const geometry = sheet.toGeometry();
        let calls = 0;
        const model = source.assemble(p => { calls++; return p === a ? {geometry,material} : null; });
        const copy = model.instantiate(), original = source.assemble();
        expect(calls).toBe(2);
        expect(original.meshes[0].geometry === a.geometry).toBe(true);
        expect(model.validation).toEqual(source.validation);
        for (const instance of [model,copy]) {
            const meshes = instance.meshes;
            expect(meshes.map(m => m.geometry.indexCount)).toEqual([21,3,21,3]);
            expect(meshes[0].geometry === geometry && meshes[2].material === material).toBe(true);
            expect(meshes[1].geometry === b.geometry && meshes[3].material === b.material).toBe(true);
        }
        expect(copy.meshes[0] === model.meshes[0]).toBe(false);
        model.scene.add(new Mesh(geometry,material));
        expect(model.meshes).toHaveLength(5);
        expect(copy.meshes).toHaveLength(4);
        expect(b.geometry.index).toBeNull();
        expect(reloadAsset(url)).toEqual([]);
    });

    it("keeps previous bindings and dependencies through failed reload and reuses the captured mapping on retry", async () => {
        const {url,path} = input("mapped"), loader = new GLTFLoader();
        const before = new MeshBasicMaterial(), after = new MeshBasicMaterial();
        before.name = "project";
        let reject = false, material = before, calls = 0;
        loader.mapPrimitive = p => {
            calls++;
            if (reject && p.primitiveIndex === 1) throw new Error("rejected by project");
            return {material};
        };
        const pending = loader.loadAsync(url);
        loader.mapPrimitive = undefined;
        const model = await pending, mesh = model.meshes[0], initial = mesh.geometry;
        const next = input("mapped","replacement");
        material = after;
        reject = true;
        const event = reloadAsset(path);
        expect(event.map(e => e.ok)).toEqual([false]);
        expect(event[0].error).toContain(`NV-ASSET-0001: ${url} mesh 0 primitive 1: rejected by project`);
        expect(reloadAsset(next.path)).toEqual([]);
        expect(mesh.geometry === initial && mesh.material === before).toBe(true);
        expect(model.instantiate().meshes[0].material === before).toBe(true);
        reject = false;
        expect(reloadAsset(path).map(e => e.ok)).toEqual([true]);
        expect(reloadAsset(path)).toEqual([]);
        expect(model.meshes[0] === mesh && mesh.material === after).toBe(true);
        expect(model.instantiate().meshes[0].geometry === mesh.geometry).toBe(true);
        expect(before.name).toBe("project");
        expect(reloadAsset(next.path).map(e => e.ok)).toEqual([true]);
        expect(calls).toBe(8);
    });

    it("returns the callback result synchronously and propagates a mapper failure to the supplied error handler", () => {
        const {url} = input("callbacks"), loader = new GLTFLoader();
        let first: Mesh | undefined, error: unknown;
        const model = loader.load(url, result => { first = result.meshes[0]; });
        expect(first === model.meshes[0] && first?.geometry instanceof BakedGeometry).toBe(true);
        const cause = new Error("cannot bind");
        loader.mapPrimitive = () => { throw cause; };
        expect(loader.load(url,undefined,undefined,e => { error=e; })).toBeUndefined();
        expect(String(error)).toContain("cannot bind");
        expect((error as Error).cause === cause).toBe(true);
        expect(reloadAsset(url)).toHaveLength(1);
    });

    for (const rig of ["skin","morph"] as const) it(`checks ${rig} bind replacements and builds independent animators`, () => {
        const {url} = input(`bind-${rig}`,`bind-${rig}`,rig), source = new GLTFLoader().prepare(url);
        const p = source.primitives[0];
        expect(p.morphCount).toBe(rig === "morph" ? 1 : 0);
        expect(p.jointLimit).toBe(rig === "skin" ? 1 : undefined);
        expect(() => source.assemble(() => ({geometry:new PlaneGeometry()}))).toThrow(rig === "skin" ? "joint influences" : "vertex count");
        if (rig === "skin") {
            const invalid = p.geometry.clone().setSkin([0,1,2,3],[0,1,0],[1,1,1]);
            expect(() => source.assemble(() => ({geometry:invalid}))).toThrow("requires 2 joints, smallest skin has 1");
        }
        const geometry = p.geometry.clone();
        const model = source.assemble(() => ({geometry})), copy = model.instantiate();
        try {
            const a = model.meshes[0], b = copy.meshes[0];
            if (!(a instanceof SkinnedMesh && b instanceof SkinnedMesh)) throw new Error("missing deformation");
            expect(a.deformedGeometry.source === geometry && b.deformedGeometry.source === geometry).toBe(true);
            expect(a.deformedGeometry !== b.deformedGeometry && a.animator !== b.animator).toBe(true);
            expect(a.deformedGeometry.morph?.count ?? 0).toBe(p.morphCount);
            model.animator!.update(0);
            copy.animator!.update(0);
        } finally { model.animator!.dispose(); copy.animator!.dispose(); model.skeleton!.dispose(); }
    });
});
