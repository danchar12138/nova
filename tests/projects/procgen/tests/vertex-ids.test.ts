import { BoxGeometry, BufferAttribute, BufferGeometry, EditableMesh, mergeGeometries } from "nova";
import { describe, expect, it } from "nova/test";

describe("editable vertex IDs", () => {
    it("joins exact seams on request, preserving indexed control faces and distinct corner samples", () => {
        const g = new BoxGeometry().deleteAttribute("vertexId");
        expect(() => EditableMesh.fromGeometry(g)).toThrow("open edge");
        let calls = 0;
        const solid = EditableMesh.fromGeometry(g, {polygons:true, vertexIds(input) {
            calls++;
            expect(input === g).toBe(true);
            return EditableMesh.positionIds(input);
        }});
        expect([calls,solid.vertexCount,solid.faceCount,solid.isClosed]).toEqual([1,8,6,true]);
        const output = solid.toGeometry();
        for (const key of ["position","normal","uv"]) {
            const read = (m: BufferGeometry) => {
                const a = m.attributes[key];
                return Array.from(m.index!.array, id => Array.from(a.array.slice(id*a.itemSize,(id+1)*a.itemSize)));
            };
            expect(read(output)).toEqual(read(g));
        }
        expect(g.hasAttribute("vertexId")).toBe(false);
        expect(EditableMesh.fromGeometry(g.toNonIndexed(), {vertexIds:EditableMesh.positionIds}).isClosed).toBe(true);
        expect(solid.bevelFace(0,0.1,0.05,3)).toHaveLength(12);
        expect(EditableMesh.fromGeometry(solid.toGeometry()).isClosed).toBe(true);
    });

    it("keeps unrelated coincident shells independent and accepts corrected IDs without changing the source", () => {
        const a = new BoxGeometry(), g = mergeGeometries([a,a]);
        const before = g.attributes.vertexId.array.slice();
        expect(EditableMesh.fromGeometry(g).vertexCount).toBe(16);
        const ids = EditableMesh.positionIds(g);
        expect(new Set(ids).size).toBe(8);
        expect(() => EditableMesh.fromGeometry(g,{vertexIds:ids})).toThrow("NV-GEOMETRY-0001");
        for (let i = a.vertexCount; i < ids.length; i++) ids[i] += 8;
        expect(EditableMesh.fromGeometry(g,{vertexIds:ids}).vertexCount).toBe(16);
        expect(g.attributes.vertexId.array).toEqual(before);
    });

    it("rejects invalid tables, conflicting positions and skin weights, and never rounds nearby points together", () => {
        const p = new BufferAttribute(Float32Array.of(0,-0,0, 0,0,0, 1e-20,0,0),3);
        const input = new BufferGeometry().setAttribute("position",p);
        expect(Array.from(EditableMesh.positionIds(input))).toEqual([0,0,1]);
        p.setXYZ(2,NaN,0,0);
        expect(() => EditableMesh.positionIds(input)).toThrow("vertex 2");
        const g = new BoxGeometry(), ids = Array.from(EditableMesh.positionIds(g));
        expect(() => EditableMesh.fromGeometry(g,{vertexIds:ids.slice(1)})).toThrow("24 IDs");
        for (const bad of [-1,0.5,NaN,2**32]) {
            expect(() => EditableMesh.fromGeometry(g,{vertexIds:[bad,...ids.slice(1)]})).toThrow("vertexIds[0]");
        }
        expect(() => EditableMesh.fromGeometry(g,{vertexIds:ids.map(() => 0)})).toThrow("conflicting positions");
        const joints = new Uint32Array(g.vertexCount);
        joints[0] = 1;
        g.setSkin(Array.from({length:joints.length+1},(_,i) => i),joints,new Float32Array(joints.length).fill(1));
        expect(() => EditableMesh.fromGeometry(g,{vertexIds:ids})).toThrow("conflicting skin weights");
    });
});
