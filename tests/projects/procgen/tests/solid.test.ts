import { bevelProfile, EditableMesh, Mesh, Physics, Raycaster, smoothNormals, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

function box(x: number, y: number, w: number, h = w): [number, number][] {
    return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
}

// Check directed incidence by shared ID (never weld positions), and compare each render
// triangle against the exact collider triangle, including orientation and corner attributes.
function volume(mesh: EditableMesh, flat = true): number {
    const { vertices, indices } = mesh.toStaticMesh(), geometry = mesh.toGeometry();
    const pos = geometry.getAttribute("position")!, normal = geometry.getAttribute("normal")!;
    const render = geometry.index!.array, edges = new Set<string>();
    expect(render.length).toBe(indices.length);
    expect(geometry.getAttribute("uv")!.array.every(Number.isFinite)).toBe(true);
    const point = (i: number) => new Vector3(vertices[i * 3], vertices[i * 3 + 1], vertices[i * 3 + 2]);
    let sum = 0;
    for (let i = 0; i < indices.length; i += 3) {
        const a = point(indices[i]), b = point(indices[i + 1]), c = point(indices[i + 2]);
        const cross = b.sub(a).cross(c.sub(a));
        sum += a.dot(cross);
        expect(cross.length() > 0).toBe(true);
        cross.normalize();
        for (let j = 0; j < 3; j++) {
            const id = indices[i + j], next = indices[i + (j + 1) % 3], k = render[i + j];
            expect(geometry.getAttribute("vertexId")!.getX(k)).toBe(id);
            edges.add(`${id}:${next}`);
            expect(point(id).distanceTo(new Vector3(pos.getX(k), pos.getY(k), pos.getZ(k)))).toBe(0);
            const n = new Vector3(normal.getX(k),normal.getY(k),normal.getZ(k));
            if (flat) expect(cross.distanceTo(n)).toBeCloseTo(0, 4);
            else { expect(n.length()).toBeCloseTo(1,5); expect(n.dot(cross) > 0).toBe(true); }
        }
    }
    expect(edges.size).toBe(indices.length);
    for (const edge of edges) expect(edges.has(edge.split(":").reverse().join(":"))).toBe(true);
    return sum / 6;
}

describe("editable solids", () => {
    it("reuses solver domains, accepts a replacement surface and rejects broken provenance or topology", () => {
        const left = EditableMesh.extrude(box(0,0,2),2).setMaterial([0],17), right = EditableMesh.extrude(box(1,0,2),2);
        const {first,solve,assemble} = left.prepareBoolean(right);
        left.setMaterial([0],23).extrudeFace(0,1);
        const shared = solve("intersect");
        expect(shared.volume).toBeCloseTo(4);
        expect(volume(assemble(shared))).toBeCloseTo(4);
        expect(solve("union").volume).toBeCloseTo(12);
        // An independent solver returns the first boundary with its original triangle order.
        const replacement = {positions:Float64Array.from(first.vertices), indices:Uint32Array.from(first.indices),
            sourceFaces:Uint32Array.from(first.faceIds), sourceMeshes:new Uint32Array(first.faceIds.length)};
        const restored = assemble(replacement);
        expect(volume(restored)).toBeCloseTo(8);
        expect(restored.face(0).materialId).toBe(17);
        expect(restored.face(1).sourceFaceId).toBe(0);
        expect(()=>assemble({...shared,sourceMeshes:[]})).toThrow("one source");
        expect(()=>assemble({...shared,sourceFaces:shared.sourceFaces.map(()=>999)})).toThrow("domain");
        expect(()=>assemble({...shared,indices:shared.indices.map(()=>-1)})).toThrow("vertex");
        expect(()=>assemble({...shared,indices:shared.indices.slice(3),sourceMeshes:shared.sourceMeshes.slice(1),
            sourceFaces:shared.sourceFaces.slice(1)})).toThrow("closed");
        expect(volume(assemble(shared))).toBeCloseTo(4);
    });

    it("locates a clipped corner by solver provenance and continues editing the diagonal", () => {
        const block = EditableMesh.extrude(box(0,0,2),2);
        const cutter = EditableMesh.extrude([[1,2],[2,1],[3,3]],3).setMaterial([2],7);
        const pair = block.prepareBoolean(cutter), raw = pair.solve("subtract");
        expect(raw.volume).toBeCloseTo(7);
        const diagonal = raw.sourceMeshes.indexOf(1);
        expect(pair.second.parents[raw.sourceFaces[diagonal]]).toBe(2);
        const cut = pair.assemble(raw);
        expect(volume(cut)).toBeCloseTo(7);
        expect(cut.face(diagonal).materialId).toBe(7);
        const {mesh,faceId} = cut.dissolveFaces(cut.coplanarFaces(diagonal));
        const rim = mesh.profileFace(faceId,[{inset:0,height:0},{inset:.1,height:.1},{inset:.2,height:.1}]);
        expect(rim.length).toBe(8);
        expect(volume(mesh)).toBeCloseTo(7 + .1*(2*Math.SQRT2 - .1*(2+Math.SQRT2) + .04/3),5);
        expect(volume(block)).toBeCloseTo(8);
    });

    it("sweeps editable sections with sharp steps and matches the sampled ellipse on a holed cap", () => {
        const make = () => EditableMesh.extrude(box(-3,-3,6),2,{holes:[box(-1,-1,2)]});
        const builtIn = make(), explicit = make(), profile = bevelProfile(.5,1,8);
        expect(profile.length).toBe(9);
        expect(profile[4].height).toBeCloseTo(Math.SQRT1_2);
        expect(explicit.profileFace(0,profile)).toEqual(builtIn.bevelFace(0,.5,1,8));
        expect(explicit.toStaticMesh()).toEqual(builtIn.toStaticMesh());
        expect(explicit.toGeometry().attributes.normal.array).toEqual(builtIn.toGeometry().attributes.normal.array);
        const stepped = make(), before = stepped.toStaticMesh();
        const start = {inset:0,height:0}, rise = {inset:0,height:.5}, ledge = {inset:.5,height:.5};
        expect(()=>stepped.profileFace(0,[start,rise,start])).toThrow("sample 2");
        expect(()=>stepped.profileFace(0,[start,rise,{...ledge,normal:[0,0]}])).toThrow("normal");
        expect(()=>stepped.profileFace(0,[start,rise,{inset:1.1,height:1}])).toThrow();
        expect(stepped.toStaticMesh()).toEqual(before);
        const rim = stepped.profileFace(0,[start,rise,ledge,{inset:.5,height:1}]);
        expect(rim.length).toBe(24);
        expect(volume(stepped)).toBeCloseTo(64 + 32*.5 + 16*.5);
        expect(stepped.toGeometry({requireUvArea:true}).uvPrecision.degenerate).toBe(0);
    });

    it("edits a triangulated annulus without internal walls or losing the selected faces", () => {
        const make = () => EditableMesh.extrude(box(-3,-3,6),2,{holes:[box(-1,-1,2)]});
        const solid = make(), cap = solid.triangulateFaces([0]).reverse();
        const before = solid.toStaticMesh();
        expect(()=>solid.bevelFace(cap,1.1,1,3)).toThrow("flips");
        expect(solid.toStaticMesh()).toEqual(before);
        for (const i of cap) solid.setMaterial([i],i+1);
        const sides = solid.bevelFace(cap,.5,1,8);
        expect(sides.length).toBe(64);
        expect(solid.coplanarFaces(0).length).toBe(cap.length);
        for (const i of cap) expect(solid.face(i).materialId).toBe(i+1);
        for (const i of sides) expect(cap.includes(solid.face(i).materialId-1)).toBe(true);
        const reference = make();
        reference.bevelFace(0,.5,1,8);
        expect(volume(solid,false)).toBeCloseTo(volume(reference,false),5);
        expect(solid.insetFace(cap,.1).length).toBe(8);
        expect(volume(solid,false)).toBeCloseTo(volume(reference,false),5);
    });

    it("replaces diagonals after repeated cuts, then rounds both openings and the outline", () => {
        const circle = (cx:number,r:number,n:number) => Array.from({length:n},(_,i):[number,number] =>
            [cx+r*Math.cos(i*Math.PI*2/n),r*Math.sin(i*Math.PI*2/n)]);
        const outer = circle(0,1.65,96), holes = [circle(0,.48,48),circle(1.09,.16,20)];
        let cut = EditableMesh.extrude(outer,.32).setMaterial([0],9);
        for (const hole of holes) cut = cut.boolean(EditableMesh.extrude(hole,.76),"subtract");
        const hit = new Raycaster(new Vector3(-1,0,2)).intersectObject(new Mesh(cut.toGeometry()))[0];
        const ids = cut.coplanarFaces(hit.faceId!), before = cut.toStaticMesh();
        const {mesh,faceId,faceIds,vertexIds} = cut.dissolveFaces(ids);
        expect(mesh.face(faceId).rings.length).toBe(3);
        expect(mesh.face(faceId).materialId).toBe(9);
        expect(ids.every(i=>faceIds[i]===faceId)).toBe(true);
        expect(new Set(faceIds).size).toBe(mesh.faceCount);
        for (const [i,k] of vertexIds.entries()) if (k>=0) expect(mesh.vertex(k)).toEqual(cut.vertex(i));
        expect(volume(mesh)).toBeCloseTo(volume(cut),5);
        mesh.bevelFace(faceId,.145,.145,6);
        const reference = EditableMesh.extrude(outer,.32,{holes});
        reference.bevelFace(0,.145,.145,6);
        expect(volume(mesh,false)).toBeCloseTo(volume(reference,false),5);
        expect(mesh.toGeometry({requireUvArea:true}).uvPrecision.first).toBe(undefined);
        expect(cut.toStaticMesh()).toEqual(before);
        mesh.setMaterial([0],33);
        expect(cut.face(0).materialId===33).toBe(false);
    });

    it("combines overlapping solids with source-face provenance and a closed collider", () => {
        const left = EditableMesh.extrude(box(0, 0, 2), 2);
        const right = EditableMesh.extrude(box(1, 0, 2), 2);
        const joined = left.boolean(right, "union");
        const removed = left.boolean(right, "subtract");
        const common = left.boolean(right, "intersect");
        expect(volume(joined)).toBeCloseTo(12);
        expect(volume(removed)).toBeCloseTo(4);
        expect(volume(common)).toBeCloseTo(4);
        for (const mesh of [joined, removed, common]) {
            const geometry = mesh.toGeometry();
            const sourceMesh = geometry.getAttribute("sourceMesh")!;
            const sourceFaceId = geometry.getAttribute("sourceFaceId")!;
            expect(sourceMesh.count).toBe(geometry.vertexCount);
            expect(sourceFaceId.count).toBe(geometry.vertexCount);
            expect(Array.from(sourceMesh.array).every(value => value === 0 || value === 1)).toBe(true);
            for (let i = 0; i < sourceMesh.count; i++)
                expect(sourceFaceId.getX(i) < (sourceMesh.getX(i) === 0 ? left.faceCount : right.faceCount)).toBe(true);
            const world = new Physics({ autoStep: false });
            world.addBody(mesh.toStaticMesh());
            world.dispose();
        }
    });

    it("matches analytic volumes across shifted, touching and disjoint boxes", () => {
        const left = EditableMesh.extrude(box(0, 0, 2), 2);
        for (const offset of [-1.5, -0.5, 0, 0.5, 1, 2, 3]) {
            const right = EditableMesh.extrude(box(offset, 0, 2), 2);
            const overlap = Math.max(0, Math.min(2, offset + 2) - Math.max(0, offset)) * 4;
            expect(volume(left.boolean(right, "intersect"))).toBeCloseTo(overlap);
            expect(volume(left.boolean(right, "subtract"))).toBeCloseTo(8 - overlap);
            expect(volume(left.boolean(right, "union"))).toBeCloseTo(16 - overlap);
        }
    });

    it("handles coincident, edge-touching and corner-touching operands", () => {
        const base = EditableMesh.extrude(box(0, 0, 2), 2);
        const coincident = EditableMesh.extrude(box(0, 0, 2), 2);
        expect(volume(base.boolean(coincident, "union"))).toBeCloseTo(8);
        expect(volume(base.boolean(coincident, "intersect"))).toBeCloseTo(8);
        expect(volume(base.boolean(coincident, "subtract"))).toBeCloseTo(0);

        const edgeTouch = EditableMesh.extrude(box(2, 0, 2), 2);
        const cornerTouch = EditableMesh.extrude(box(2, 2, 2), 2);
        for (const touching of [edgeTouch, cornerTouch]) {
            expect(volume(base.boolean(touching, "union"))).toBeCloseTo(16);
            expect(volume(base.boolean(touching, "intersect"))).toBeCloseTo(0);
            expect(volume(base.boolean(touching, "subtract"))).toBeCloseTo(8);
        }
    });

    it("composes empty solids without aliasing either operand or losing source IDs", () => {
        const a = EditableMesh.extrude(box(0, 0, 1), 1), empty = a.boolean(a, "subtract");
        for (const op of ["union", "subtract", "intersect"] as const) {
            expect(empty.boolean(empty, op).faceCount).toBe(0);
            for (const side of [0, 1]) {
                const result = side ? empty.boolean(a, op) : a.boolean(empty, op);
                const remains = op === "union" || (op === "subtract" && side === 0);
                expect(volume(result)).toBeCloseTo(remains ? 1 : 0);
                if (!remains) continue;
                const g = result.toGeometry();
                expect(g.getAttribute("sourceMesh")!.array.every(id => id === side)).toBe(true);
                expect(new Set(g.getAttribute("sourceFaceId")!.array).size).toBe(a.faceCount);
                result.extrudeFace(0, 1);
                expect(a.faceCount).toBe(6);
            }
        }
        expect(() => empty.boolean(empty, "invalid" as "union")).toThrow("operation");
    });

    it("solves thin overlaps before rounding and reports an unrepresentable float32 result", () => {
        const base = EditableMesh.extrude(box(0, 0, 1), 1);
        const overlap = (width: number) => base.boolean(EditableMesh.extrude(box(1 - width, 0, 1), 1), "intersect");
        expect(overlap(0).faceCount).toBe(0);
        expect(() => overlap(1e-8)).toThrow("float32");
        const thin = overlap(1e-7);
        let min = Infinity;
        for (let i = 0; i < thin.vertexCount; i++) min = Math.min(min, thin.vertex(i).x);
        expect(Math.abs(min - (1 - 1e-7)) < 1e-14).toBe(true);
        expect(volume(thin) > 0).toBe(true);
    });

    it("keeps dense convex caps local and closed without accepting a multiply wound star", () => {
        const ring = (n: number, radius: number, step = 1) => Array.from({ length: n }, (_, i) => {
            const angle = 2 * Math.PI * step * i / n;
            return [radius * Math.cos(angle), radius * Math.sin(angle)] as const;
        });
        expect(() => EditableMesh.extrude(ring(7, 1, 2), 1)).toThrow("intersecting edges");
        const n = 1024, outer = EditableMesh.extrude(ring(n, 2), 1);
        const inner = EditableMesh.extrude(ring(n, 1).reverse(), 1);
        const cap = outer.toStaticMesh().indices.slice(0, 3 * (n - 2));
        const incidence = new Map<number, number>();
        for (const v of cap) incidence.set(v, 1 + (incidence.get(v) ?? 0));
        expect(Math.max(...incidence.values()) < 32).toBe(true);
        expect(volume(outer.boolean(inner, "subtract"))).toBeCloseTo(1.5 * n * Math.sin(2 * Math.PI / n), 5);
    });

    it("preserves normalized boolean volumes and closed topology across scales", () => {
        for (const scale of [1e-9, 0.01, 1, 100, 1e9]) {
            const left = EditableMesh.extrude(box(0, 0, 2 * scale), 2 * scale);
            const right = EditableMesh.extrude(box(scale, 0, 2 * scale), 2 * scale);
            expect(volume(left.boolean(right, "union")) / scale ** 3).toBeCloseTo(12);
            expect(volume(left.boolean(right, "subtract")) / scale ** 3).toBeCloseTo(4);
            expect(volume(left.boolean(right, "intersect")) / scale ** 3).toBeCloseTo(4);
        }
    });

    it("keeps a perforated multi-face cutter closed through a larger boolean", () => {
        const holes = Array.from({ length: 36 }, (_, i) =>
            box(0.5 + (i % 6), 0.5 + Math.floor(i / 6), 0.5));
        const cutter = EditableMesh.extrude(box(0, 0, 7), 4, { holes });
        const target = EditableMesh.extrude(box(-1, -1, 9), 2);
        const result = target.boolean(cutter, "subtract");
        expect(volume(result)).toBeCloseTo(162 - (49 - 9) * 2);
        expect(result.faceCount > 100).toBe(true);
        expect(result.toStaticMesh().indices.length > 300).toBe(true);
    });

    it("keeps collinear corners and opposite-winding holes in a concave outline", () => {
        const outer = [[0,0],[4,0],[8,0],[8,3],[3,3],[3,7],[0,7]] as const;
        const holes = [box(1,1,1), box(5,1,1).reverse(), box(1,4,1)];
        const make = () => EditableMesh.extrude([...outer].reverse(), 2, { holes });
        const mesh = make();
        expect(mesh.vertexCount).toBe(38);
        expect(mesh.face(0).rings.length).toBe(4);
        expect(mesh.toStaticMesh()).toEqual(make().toStaticMesh());
        expect(volume(mesh)).toBeCloseTo(66);
        mesh.insetFace(1, 0.1);
        expect(volume(mesh)).toBeCloseTo(66);
    });

    it("edits any planar face, keeps IDs and returns detached snapshots", () => {
        const mesh = EditableMesh.extrude(box(0, 0, 4, 3), 2);
        const front = mesh.face(0), before = mesh.toStaticMesh();
        expect(mesh.insetFace(2, 0.5)).toEqual([6, 7, 8, 9]);
        mesh.extrudeFace(2, 1);
        expect(volume(mesh)).toBeCloseTo(27);
        expect(mesh.face(0)).toEqual(front);
        front.rings[0][0] = -1;
        mesh.vertex(0).x = 100;
        expect(mesh.vertex(0).x).toBe(0);
        expect(mesh.face(0).rings[0][0]).toBe(4);
        expect(before.vertices.length).toBe(24);
        mesh.bevelFace(2, 0.25, 0.5);
        expect(volume(mesh)).toBeCloseTo(27 + 0.5 * (3 - 1 + 0.25 / 3), 5);
    });

    it("maps a picked triangle back to a polygon and edits it without changing the old snapshot", () => {
        const mesh = EditableMesh.extrude(box(0, 0, 3), 2);
        const view = new Mesh(mesh.toGeometry());
        const ray = new Raycaster(new Vector3(5, 1.2, 1), new Vector3(-1, 0, 0));
        const hit = ray.intersectObject(view)[0];
        const polygon = view.geometry.getAttribute("faceId")!.getX(hit.face.a);
        expect(polygon).toBe(3);
        mesh.insetFace(polygon, 0.25);
        mesh.extrudeFace(polygon, 0.5);
        expect(ray.intersectObject(view)[0].distance).toBeCloseTo(2);
        view.geometry = mesh.toGeometry();
        const updated = ray.intersectObject(view)[0];
        expect(updated.distance).toBeCloseTo(1.5);
        expect(view.geometry.getAttribute("faceId")!.getX(updated.face.b)).toBe(polygon);
    });

    it("bevels outer and inner walls together at different scales", () => {
        for (const s of [0.001, 1, 1000]) {
            const mesh = EditableMesh.extrude(box(-3*s, -3*s, 6*s), 2*s, { holes: [box(-s,-s,2*s)] });
            const rim = mesh.bevelFace(0, 0.5*s, s);
            expect(rim.length).toBe(8);
            expect(volume(mesh) / s ** 3).toBeCloseTo(64 + 24, 4);
            mesh.extrudeFace(rim[0], 0.05*s);
            expect(volume(mesh) / s ** 3 > 88).toBe(true);
        }
    });

    it("rounds perforated rims to an ellipse, retaining metric seams and editable faces", () => {
        // Every z slice has area (6-2d)^2 - (2+2d)^2 = 32-32d. Integrating the
        // elliptical inset d gives mean inset width*(1-pi/4) above the original cap.
        const exact = 64 + 32 * (1 - 0.5*(1-Math.PI/4));
        for (const scale of [0.001,1,1000]) {
            const solid = EditableMesh.extrude(box(-3*scale,-3*scale,6*scale),2*scale,{holes:[box(-scale,-scale,2*scale)]});
            solid.setMaterial([0],7);
            const ids = solid.bevelFace(0,0.5*scale,scale,16);
            expect(ids.length).toBe(128);
            expect(solid.isClosed).toBe(true);
            expect(Math.abs(volume(solid,false)/scale**3 - exact) < 0.021).toBe(true);
            const g = solid.toGeometry({requireUvArea:true}), {uv,normal,faceId} = g.attributes;
            for (let i=0; i<ids.length; i++) {
                const face = solid.face(ids[i]);
                expect(face.materialId).toBe(7);
                expect(face.sourceFaceId).toBe(0);
                const base = faceId.array.indexOf(ids[i]);
                if (i >= 8) for (const j of [0,1]) {
                    const prev = base - 32 + 3 - j;
                    for (const attr of [uv,normal]) {
                        const row = (v:number) => Array.from(attr.array.subarray(v*attr.itemSize,(v+1)*attr.itemSize));
                        expect(row(base+j)).toEqual(row(prev));
                    }
                }
            }
            const smooth = smoothNormals(g,{source:"corners",creaseAngle:Math.PI/4});
            expect(smooth.attributes.position.array).toEqual(g.attributes.position.array);
            expect(smooth.attributes.uv.array).toEqual(uv.array);
            expect(smooth.polygonTriangles).toEqual(g.polygonTriangles);
            for (let i=0;i<8;i++) expect(smooth.attributes.normal.getZ(i)).toBeCloseTo(1,6);
            const again = EditableMesh.fromGeometry(smooth,{polygons:true});
            expect(again.isClosed).toBe(true);
            again.extrudeFace(0,scale*.25);
            expect(volume(again,false)>volume(solid,false)).toBe(true);
        }
    });

    it("keeps a failed rounded edit atomic and allows later Boolean cuts", () => {
        const solid = EditableMesh.extrude(box(-2,-2,4),1);
        const before = solid.toStaticMesh();
        for (const n of [-1,0,0.2,Infinity,NaN]) expect(()=>solid.bevelFace(0,.25,.25,n)).toThrow("segments");
        expect(()=>solid.bevelFace(0,2,.25,6)).toThrow("collapses");
        expect(()=>solid.bevelFace(0,.25,1e-12,6)).toThrow("float32");
        expect(solid.toStaticMesh()).toEqual(before);
        solid.bevelFace(0,.25,.25,6);
        const cut = solid.boolean(EditableMesh.extrude(box(-.5,-.5,1),3),"subtract");
        expect(cut.isClosed).toBe(true);
        expect(volume(solid,false)-volume(cut,false)).toBeCloseTo(1.25,5);
    });

    it("rejects invalid loops, touching, overlapping, nested holes and float collapse", () => {
        for (const outline of [[], [[0,0],[0,1],[0,1]], [[0,0],[3,2],[0,3],[2,0]],
            box(NaN,0,1), box(1e9,0,1)] as [number, number][][]) {
            expect(() => EditableMesh.extrude(outline, 1)).toThrow("NV-GEOMETRY-0001");
        }
        for (const holes of [[box(0,1,1)], [box(5,1,1)], [box(1,1,2),box(2,2,1.5)], [box(1,1,2),box(1.5,1.5,1)]]) {
            expect(() => EditableMesh.extrude(box(0,0,4), 1, { holes })).toThrow("NV-GEOMETRY-0001");
        }
    });

    it("preserves the last valid state on rejected edits", () => {
        const mesh = EditableMesh.extrude(box(0,0,4), 1, { holes: [box(1,1,2)] });
        const before = mesh.toStaticMesh();
        expect(() => mesh.insetFace(0, 0.55)).toThrow("face 0");
        expect(() => mesh.extrudeFace(-1, 1)).toThrow("face -1");
        expect(() => mesh.extrudeFace(0, 1e-8)).toThrow("float32");
        expect(() => mesh.bevelFace(1, 2, 1)).toThrow("collapses");
        expect(() => mesh.extrudeFace(0, Infinity)).toThrow("distance");
        expect(mesh.toStaticMesh()).toEqual(before);
        mesh.extrudeFace(0, 1);
        expect(volume(mesh)).toBeCloseTo(24);
    });

    it("rejects contact and tunnelling across a hole before committing the edit", () => {
        const mesh = EditableMesh.extrude(box(-3,-3,6), 1, { holes: [box(-1,-1,2)] });
        // A full wall would overlap the two adjacent walls. Isolate a smaller patch first.
        expect(() => mesh.extrudeFace(6, 0.2)).toThrow("obstructed");
        mesh.insetFace(6, 0.1);
        const before = mesh.toStaticMesh();
        for (const distance of [2, 2.5]) {
            expect(() => mesh.extrudeFace(6, distance)).toThrow("obstructed by face 8");
            expect(mesh.toStaticMesh()).toEqual(before);
        }
        mesh.extrudeFace(6, 1.5);
        expect(volume(mesh)).toBeCloseTo(32 + 1.5 * 1.8 * 0.8);
    });

    it("preserves all through-holes in an aligned grid", () => {
        const holes = Array.from({ length: 16 }, (_, i) => box(2 * (i % 4) + 0.5, 2 * Math.floor(i / 4) + 0.5, 1));
        const mesh = EditableMesh.extrude(box(0,0,8), 0.5, { holes });
        expect(volume(mesh)).toBeCloseTo(24);
    });

    it("changes real ray and sphere clearance from the same opening parameter", () => {
        for (const r of [0.25, 0.75]) {
            const mesh = EditableMesh.extrude(box(-2,-2,4), 0.4, { holes: [box(-r,-r,2*r)] });
            mesh.bevelFace(0, 0.08, 0.1);
            const world = new Physics({ autoStep: false });
            try {
                world.addBody(mesh.toStaticMesh());
                expect(world.raycast([0,0,2], [0,0,-1], 4)).toBe(null);
                expect(world.raycast([1.5,0,2], [0,0,-1], 4)!.distance).toBeCloseTo(1.5);
                expect(world.raycast([0,0,0.2], [1,0,0], 2)!.distance).toBeCloseTo(r);
                expect(world.sweepSphere([0,0,2], [0,0,-1], 4, 0.4) === null).toBe(r > 0.4);
            } finally { world.dispose(); }
        }
    });
});
