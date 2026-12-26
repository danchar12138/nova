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

/** @internal Partition a single oriented draw group without crossing its triangle edges or changing any samples.
 * A diagonal between two convex pieces can disappear if the two joined corners stay convex. Splice the
 * half-edge cycles in constant time, then gather the original triangles once per connected piece. */
export function convexParts(triangles: number[], normal: Vector3, read: (i: number, out: Vector3) => Vector3) {
    const count = triangles.length, next = new Uint32Array(count), prev = new Uint32Array(count);
    const owners = new Uint32Array(count/3), sides = new Map<string,number>();
    const candidates: {i:number; j:number; score:number}[] = [];
    const root = (i: number) => {
        while (owners[i] !== i) { owners[i] = owners[owners[i]]; i = owners[i]; }
        return i;
    };
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), cross = new Vector3();
    // Prefer balanced joins. A negative score rejects a reflex or flat corner in the face projection.
    function quality(i: number, j: number) {
        read(triangles[i],b);
        read(triangles[prev[i]],a).sub(b);
        read(triangles[next[next[j]]],c).sub(b);
        const area = cross.crossVectors(c,a).dot(normal);
        return area > 0 ? area / Math.sqrt(a.lengthSq()*c.lengthSq()) : -1;
    }
    for (let i = 0; i < count; i++) {
        next[i] = i%3 === 2 ? i-2 : i+1;
        prev[i] = i%3 === 0 ? i+2 : i-1;
        if (i%3 === 0) owners[i/3] = i/3;
    }
    for (let i = 0; i < count; i++) {
        const x = triangles[i], y = triangles[next[i]], j = sides.get(`${y}:${x}`);
        if (j === undefined) sides.set(`${x}:${y}`,i);
        else {
            const score = Math.min(quality(i,j),quality(j,i));
            if (score > 0) candidates.push({i,j,score});
        }
    }
    candidates.sort((a,b)=>b.score-a.score);
    for (const {i,j} of candidates) {
        const x = root(Math.floor(i/3)), y = root(Math.floor(j/3));
        if (x === y || quality(i,j) <= 0 || quality(j,i) <= 0) continue;
        owners[x] = y;
        next[prev[i]] = next[j]; prev[next[j]] = prev[i];
        next[prev[j]] = next[i]; prev[next[i]] = prev[j];
        next[i] = i; next[j] = j;
    }
    const parts = new Map<number,{ring:number[]; triangles:number[]}>();
    for (let i = 0; i < count; i++) {
        const id = root(Math.floor(i/3));
        if (!parts.has(id)) parts.set(id,{ring:[],triangles:[]});
        const part = parts.get(id)!;
        part.triangles.push(triangles[i]);
        if (!part.ring.length && next[i] !== i) {
            let j = i;
            do { part.ring.push(triangles[j]); j = next[j]; } while (j !== i);
        }
    }
    for (const part of parts.values()) if (part.ring.length !== part.triangles.length/3 + 2 || new Set(part.ring).size !== part.ring.length)
        throw new NovaError("NV-GEOMETRY-0001","convex partition requires simple control faces");
    return Array.from(parts.values());
}
