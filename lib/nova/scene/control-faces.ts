import { Vector3 } from "../math/vector";
import { NovaError } from "../errors";
import type { BufferGeometry } from "./geometry";

/** @internal Resolve oriented boundary rings from consecutive triangle groups. Never group by position or provenance. */
export function* controlFaces(g: BufferGeometry, grouped = true) {
    const idx = g.index?.array, counts = grouped ? g.polygonTriangles : undefined, pos = g.attributes.position;
    const read = (i: number) => idx ? idx[i] : i;
    const a = new Vector3(), b = new Vector3(), c = new Vector3();
    let offset = 0;
    for (let face = 0; face < (counts?.length ?? g.indexCount/3); face++) {
        const fail = (why: string): never => { throw new NovaError("NV-GEOMETRY-0001",`polygon ${face}: ${why}`); };
        const n = counts ? counts[face] : 1, start = offset;
        offset += 3*n;
        if (!n || offset > g.indexCount) fail("invalid polygonTriangles count");
        const p = read(start), q = read(start+1), r = read(start+2);
        const normal = new Vector3();
        function area(i: number,j: number,k: number) {
            a.fromBufferAttribute(pos,i);
            return b.fromBufferAttribute(pos,j).sub(a).cross(c.fromBufferAttribute(pos,k).sub(a));
        }
        normal.copy(area(p,q,r));
        let rings: number[][];
        if (n === 1) {
            rings = [[p,q,r]];
        } else if (n === 2) {
            // Rotate either diagonal to the common oriented quad boundary.
            let ring: number[] | undefined;
            for (let i = 0; i < 3 && !ring; i++) for (let j = 0; j < 3; j++) {
                const x = read(start+i), y = read(start+(i+1)%3);
                if (read(start+3+j) === y && read(start+3+(j+1)%3) === x)
                    ring = [x,read(start+3+(j+2)%3),y,read(start+(i+2)%3)];
            }
            if (!ring || new Set(ring).size !== 4) fail("expected two triangles sharing one reversed edge");
            rings = [ring!];
            normal.add(area(read(start+3),read(start+4),read(start+5)));
        } else {
            const edges = new Map<string,[number,number]>(), all = new Set<number>();
            for (let t = start; t < offset; t+=3) {
                if (t !== start) normal.add(area(read(t),read(t+1),read(t+2)));
                for (let i = 0; i < 3; i++) {
                    const x = read(t+i), y = read(t+(i+1)%3), key = `${x}:${y}`;
                    if (edges.has(key)) fail(`duplicate side ${key}`);
                    edges.set(key,[x,y]); all.add(x);
                }
            }
            const next = new Map<number,number>();
            for (const [x,y] of edges.values()) if (!edges.has(`${y}:${x}`)) {
                if (next.has(x)) fail(`branch at corner ${x}`);
                next.set(x,y);
            }
            if (next.size !== all.size) fail("interior vertices cannot be represented by boundary rings");
            rings = [];
            while (next.size) {
                const ring: number[] = [];
                let x = next.keys().next().value!;
                do {
                    if (!next.has(x)) fail("open boundary");
                    ring.push(x);
                    const y = next.get(x)!;
                    next.delete(x); x = y;
                } while (x !== ring[0]);
                if (ring.length < 3) fail("short boundary");
                let signed = 0;
                for (let j = 2; j < ring.length; j++) signed += area(ring[0],ring[j-1],ring[j]).dot(normal);
                if (signed > 0) rings.unshift(ring); else rings.push(ring);
            }
            if (n !== all.size + 2*rings.length - 4) fail("disconnected or incomplete polygon");
        }
        if (!(normal.lengthSq() > 0)) fail("degenerate or inconsistent winding");
        normal.normalize();
        for (let t = start; t < offset; t+=3) if (!(area(read(t),read(t+1),read(t+2)).dot(normal) > 0))
            fail(`triangle ${t/3} collapses or flips`);
        yield {start, end:offset, rings, normal};
    }
    if (offset !== g.indexCount) throw new NovaError("NV-GEOMETRY-0001","polygonTriangles must cover the entire index");
}
