import { auditGeometry, branchJunction, type BufferGeometry, DoubleSide, EditableMesh, Mesh, MeshBasicMaterial,
    OrthographicCamera, Raycaster, Renderer, Scene, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

type Point = readonly [number, number, number];
const axes = [new Vector3(0,-1,0), new Vector3(-1,.52,.15).normalize(), new Vector3(.61,.8,-.25).normalize()];

function ring(axis: Vector3, d: number, radius: number, count: number, phase = 0): Point[] {
    const x = axis.clone().cross(new Vector3(0,0,1)).normalize(), y = axis.clone().cross(x);
    return Array.from({length:count}, (_, k) => {
        const t = 2*Math.PI*k/count + phase;
        const p = axis.clone().multiplyScalar(d).addScaledVector(x, radius*Math.cos(t)).addScaledVector(y, radius*.86*Math.sin(t));
        return [p.x,p.y,p.z];
    });
}

function fork() {
    return [
        [ring(axes[0],.48,.34,13), ring(axes[0],1.3,.39,19)],
        [ring(axes[1],.62,.21,7), ring(axes[1],1.2,.19,16,.06), ring(axes[1],2,.13,5,.11)],
        [ring(axes[2],.54,.28,11), ring(axes[2],1.7,.18,8)]
    ];
}

function key(p: Point) { return p.map(Math.fround).join(","); }

// Check the emitted buffers by geometric position as well as by logical vertex.
// A different id for a seam copy, or one id for two positions, must both fail.
function verify(g: BufferGeometry, arms: Point[][][], capped: boolean) {
    const report = auditGeometry(g);
    expect(report.layoutErrors.length).toBe(0);
    expect(JSON.stringify(report.issues)).toBe("{}");
    expect(report.normalsCompared).toBe(g.indexCount/3);
    const {position, normal, uv, vertexId} = g.attributes, indices = g.index!.array;
    const positions = new Map<number,string>(), ids = new Map<string,number>();
    const copies = new Map<number,number[]>();
    const n = (i: number) => new Vector3().fromArray(normal.array, 3*i);
    const p = (i: number) => new Vector3().fromArray(position.array, 3*i);
    for (let i = 0; i < g.vertexCount; i++) {
        const id = vertexId.getX(i), pos = p(i).toArray().join(",");
        expect(positions.get(id) ?? pos).toBe(pos);
        expect(ids.get(pos) ?? id).toBe(id);
        positions.set(id,pos);
        ids.set(pos,id);
        if (!copies.has(id)) copies.set(id,[]);
        copies.get(id)!.push(i);
        expect(n(i).length()).toBeCloseTo(1,5);
    }
    expect(positions.size).toBe(arms.flat(2).length);
    expect(uv.array.every(x => x > 0 && x < 1)).toBe(true);
    const edges = new Set<string>(), adjacency = new Map<number,number[]>();
    const fans = new Map<number,Map<number,number>>();
    let volume6 = 0;
    for (let k = 0; k < indices.length; k += 3) {
        const a = indices[k], b = indices[k+1], c = indices[k+2];
        const face = p(b).sub(p(a)).cross(p(c).sub(p(a)));
        volume6 += p(a).dot(face);
        const det = (uv.getX(b)-uv.getX(a))*(uv.getY(c)-uv.getY(a)) - (uv.getY(b)-uv.getY(a))*(uv.getX(c)-uv.getX(a));
        expect(det > 0).toBe(true);
        for (let j = 0; j < 3; j++) {
            const i = indices[k+j], x = vertexId.getX(i), y = vertexId.getX(indices[k+(j+1)%3]);
            expect(n(i).dot(face) > 0).toBe(true);
            edges.add(`${x}:${y}`);
            if (!adjacency.has(x)) adjacency.set(x,[]);
            adjacency.get(x)!.push(y);
            if (!fans.has(x)) fans.set(x,new Map());
            fans.get(x)!.set(y,vertexId.getX(indices[k+(j+2)%3]));
        }
    }
    expect(edges.size).toBe(g.indexCount);
    // Each vertex link must be one cycle or one boundary chain, never two fans
    // pinched together at a vertex even when all edge counts happen to match.
    for (const link of fans.values()) {
        const incoming = new Set(link.values());
        const starts = [...link.keys()].filter(k => !incoming.has(k));
        expect(starts.length <= 1).toBe(true);
        const first = starts[0] ?? link.keys().next().value!;
        let cursor: number | undefined = first;
        const seen = new Set<number>();
        while (cursor !== undefined && link.has(cursor) && !seen.has(cursor)) {
            seen.add(cursor);
            cursor = link.get(cursor);
        }
        expect(seen.size).toBe(link.size);
        if (!starts.length) expect(cursor).toBe(first);
    }
    const connected = new Set([0]);
    for (const id of connected) for (const other of adjacency.get(id)!) connected.add(other);
    expect(connected.size).toBe(positions.size);
    const openings = new Set<string>();
    for (const arm of arms) for (const [j, row] of arm.entries()) {
        const end = j === arm.length-1;
        for (const [k, pt] of row.entries()) {
            const a = ids.get(key(pt))!, b = ids.get(key(row[(k+1)%row.length]))!;
            const pair = [`${a}:${b}`,`${b}:${a}`];
            expect(pair.filter(e => edges.has(e)).length).toBe(end && !capped ? 1 : 2);
            if (end && !capped) openings.add(pair.find(e => edges.has(e))!);
            const split = copies.get(a)!;
            if (arm.length > 1 && (!j || !k)) expect(split.length >= 2).toBe(true);
            const normals = new Set(split.map(i => n(i).toArray().join(",")));
            expect(normals.size).toBe(capped && end ? 2 : 1);
            expect(new Set(split.map(i => `${uv.getX(i)},${uv.getY(i)}`)).size).toBe(split.length);
        }
    }
    for (const e of edges) expect(edges.has(e.split(":").reverse().join(":"))).toBe(!openings.has(e));
    expect(positions.size - (edges.size+openings.size)/2 + g.indexCount/3).toBe(2 - (capped ? 0 : arms.length));
    if (capped) expect(volume6 > 0).toBe(true);
}

describe("branch junction", () => {
    it("keeps asymmetric ports clear and stitches unequal densities with smooth UV cuts", () => {
        const arms = fork();
        arms[1][1] = [arms[1][1][0], ...arms[1][1].slice(1).reverse()];
        const g = branchJunction(arms);
        verify(g, arms, false);
        const mesh = new Mesh(g, new MeshBasicMaterial({side:DoubleSide}));
        for (const axis of axes) expect(new Raycaster(new Vector3(),axis,0,2.1).intersectObject(mesh).length).toBe(0);
    });

    it("closes only the tips and preserves a single solid through collision extraction", () => {
        const arms = fork(), g = branchJunction(arms,{caps:true});
        verify(g,arms,true);
        const solid = EditableMesh.fromGeometry(g), collider = solid.toStaticMesh();
        expect(collider.vertices.length).toBe(3*arms.flat(2).length);
        expect(collider.indices.length).toBe(g.indexCount);
        // Import compacts vertex ids in first-use order. Compare actual corners and the mapping.
        const remap = new Map<number,number>();
        for (const [k,id] of collider.indices.entries()) {
            const index = g.index!.array[k], logical = g.attributes.vertexId.getX(index);
            expect(remap.get(logical) ?? id).toBe(id);
            remap.set(logical,id);
            for (let c = 0; c < 3; c++) expect(collider.vertices[3*id+c]).toBe(g.attributes.position.array[3*index+c]);
        }
        expect(new Set(remap.values()).size).toBe(arms.flat(2).length);
        const mesh = new Mesh(g, new MeshBasicMaterial({side:DoubleSide}));
        for (const [i,axis] of axes.entries()) {
            const hits = new Raycaster(new Vector3(.003,.002,.001),axis).intersectObject(mesh);
            expect(hits.length).toBe(1);
            expect(hits[0].distance).toBeCloseTo([1.3,2,1.7][i],2);
        }
    });

    it("handles bare four-way ports and coplanar hull facets across scales", () => {
        for (const s of [1e-5,1,1e4]) {
            const ports = [[1,0],[-1,0],[0,1],[0,-1]].map(([x,y]) => [ring(new Vector3(x,y,0),s,s*.35,8)]);
            verify(branchJunction(ports),ports,false);
        }
    });

    it("keeps packed UV triangles disjoint even with uneven sampling and reversed port winding", () => {
        const arms = fork();
        const dense = ring(axes[0],1.3,.39,61);
        arms[0][1] = dense.filter((_,k) => k < 30 || k%4 === 0);
        arms[2][0] = [arms[2][0][0], ...arms[2][0].slice(1).reverse()];
        const g = branchJunction(arms,{caps:true});
        verify(g,arms,true);
        const uv = g.attributes.uv, ids = g.index!.array;
        // For two CCW triangles with disjoint interiors, an edge of one separates
        // the other on its right. Shared edges and shared corners are allowed.
        function separated(a: number, b: number) {
            for (let k = 0; k < 3; k++) {
                const p = ids[a+k], q = ids[a+(k+1)%3];
                const dx = uv.getX(q)-uv.getX(p), dy = uv.getY(q)-uv.getY(p);
                let left = false;
                for (let j = 0; j < 3; j++) {
                    const r = ids[b+j];
                    if (dx*(uv.getY(r)-uv.getY(p)) > dy*(uv.getX(r)-uv.getX(p))) left = true;
                }
                if (!left) return true;
            }
            return false;
        }
        for (let i = 0; i < ids.length; i += 3) for (let j = 0; j < i; j += 3) {
            if (!separated(i,j) && !separated(j,i)) throw new Error(`UV overlap between triangles ${i/3} and ${j/3}`);
        }
    });

    it("covers the projected joint and leaves the fork gap open at two view scales", async () => {
        const renderer = new Renderer({width:256,height:256,present:false,upscaler:"off"});
        try {
            const scene = new Scene();
            scene.add(new Mesh(branchJunction(fork(),{caps:true}),new MeshBasicMaterial({color:0xffffff})));
            for (const extent of [1.5,4]) {
                const camera = new OrthographicCamera(-extent,extent,extent,-extent,.01,20);
                camera.position.set(0,0,6);
                renderer.render(scene,camera);
                const shot = await renderer.outputTexture.read(), pixels = new Uint8Array(shot.data);
                const filled = (x: number,y: number) => {
                    const col = Math.floor(128+128*x/extent), row = Math.floor(128-128*y/extent);
                    return pixels[row*shot.rowPitch+4*col] > 64;
                };
                for (const axis of axes) for (let k = 0; k <= 100; k++) for (const lateral of [-.08,0,.08]) {
                    const d = k/100;
                    expect(filled(d*axis.x-lateral*axis.y,d*axis.y+lateral*axis.x)).toBe(true);
                }
                expect(filled(0,1.05)).toBe(false);
            }
        } finally { renderer.dispose(); }
    });

    it("bounds hull work and rejects nonplanar and multiply wound ports", () => {
        const arms = fork();
        expect(() => branchJunction([[ring(axes[0],.48,.34,2048)], ...arms.slice(1)])).toThrow("2048");
        const row = arms[0][0];
        const star = row.map((_,k) => row[(k*2)%row.length]);
        expect(() => branchJunction([[star], ...arms.slice(1)])).toThrow("winds more than once");
        row[3] = [row[3][0], row[3][1]+.01, row[3][2]];
        expect(() => branchJunction(arms)).toThrow("non-planar");
    });

    it("rejects buried ports, crossed sections, invalid samples and float32 collapse", () => {
        const arms = fork();
        expect(() => branchJunction(arms.slice(1))).toThrow("three arms");
        expect(() => branchJunction([...arms,arms[0]])).toThrow("port plane");
        arms[1][1] = ring(axes[1],.4,.15,9);
        expect(() => branchJunction(arms)).toThrow("advance outwards");
        const bad = fork();
        bad[0][0][2] = bad[0][0][1];
        expect(() => branchJunction(bad)).toThrow("strictly convex");
        bad[0][0][2] = [NaN,0,0];
        expect(() => branchJunction(bad)).toThrow("finite");
        const far = fork().map(arm => arm.map(row => row.map(([x,y,z]) => [x+1e8,y+1e8,z+1e8] as const)));
        expect(() => branchJunction(far)).toThrow("float32");
    });
});
