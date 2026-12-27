import { Vector3 } from "../math/vector";
import { invalid, type XY } from "./polygon";

type Triangle = [number, number, number];

// Keep the first corner as the UV cut even when reversing an inward ring. Use a
// planar copy for hull predicates only. Output retains every original coordinate.
function branchRing(points: Vector3[], inside: Vector3, arm: number, row: number) {
    const label = `branch ${arm} ring ${row}`;
    if (points.length < 3) invalid(null, `${label} needs at least three corners`);
    const origin = points[0], axis = new Vector3(), center = new Vector3();
    const local = points.map(p => p.clone().sub(origin));
    let size = 0;
    for (const [i, p] of local.entries()) {
        center.add(p);
        size = Math.max(size, p.length());
        if (i) axis.add(local[i-1].clone().cross(p));
    }
    center.divideScalar(points.length).add(origin);
    if (axis.length() <= size * size * 1e-12) invalid(null, `${label} has no oriented area`);
    axis.normalize();
    if (axis.dot(inside.clone().sub(center)) > 0) {
        axis.multiplyScalar(-1);
        points = [origin, ...points.slice(1).reverse()];
    }
    const flat = points.map(p => {
        const h = axis.dot(p.clone().sub(center));
        if (Math.abs(h) > size * 1e-6) invalid(null, `${label} is non-planar`);
        return p.clone().addScaledVector(axis, -h);
    });
    const x = flat[1].clone().sub(flat[0]).normalize(), y = axis.clone().cross(x);
    let radius = 0;
    for (const p of flat) radius = Math.max(radius, p.distanceTo(center));
    const uv = flat.map((p): XY => {
        const d = p.clone().sub(center);
        return [0.5 + d.dot(x)/(2*radius), 0.5 + d.dot(y)/(2*radius)];
    });
    // Strict turns plus a single sweep around the centroid exclude star polygons.
    let angle = 0;
    for (const [i, [a,b]] of uv.entries()) {
        const [c,d] = uv[(i+1) % uv.length], [e,f] = uv[(i+2) % uv.length];
        if ((c-a)*(f-d) - (d-b)*(e-c) <= 1e-13) invalid(null, `${label} must be strictly convex at edge ${i}`);
        angle += Math.atan2((a-.5)*(d-.5) - (b-.5)*(c-.5), (a-.5)*(c-.5) + (b-.5)*(d-.5));
    }
    if (Math.abs(angle - 2*Math.PI) > 1e-6) invalid(null, `${label} winds more than once`);
    return { points, flat, center, axis, uv };
}

type Ring = ReturnType<typeof branchRing>;

// Incremental convex hull seeded with a whole exposed port and an apex. Each
// visible patch is replaced by a fan on its horizon. Coplanar faces stay put.
function branchHull(ports: Ring[]) {
    const points = ports.flatMap(port => port.flat);
    const owner = ports.flatMap((port, i) => port.points.map(() => i));
    const count = points.length, base = ports[0].points.length;
    let scale = 0;
    for (const p of points) scale = Math.max(scale, p.distanceTo(points[0]));
    const eps = scale * 1e-11;
    for (const [i, port] of ports.entries()) {
        for (const [j, p] of points.entries()) {
            if (owner[j] !== i && port.axis.dot(p.clone().sub(port.center)) >= -eps)
                invalid(null, `branch ${i} port plane must have branch ${owner[j]} strictly behind it`);
        }
    }
    function face(a: number, b: number, c: number) {
        const n = points[b].clone().sub(points[a]).cross(points[c].clone().sub(points[a]));
        if (!n.lengthSq()) invalid(null, "degenerate branch hull horizon");
        return { corners: [a,b,c] as Triangle, n: n.normalize() };
    }
    let faces: ReturnType<typeof face>[] = [];
    for (let i = 1; i+1 < base; i++) faces.push(face(0,i,i+1));
    for (let i = 0; i < base; i++) faces.push(face((i+1)%base,i,base));
    const delta = new Vector3();
    for (let k = base+1; k < count; k++) {
        const horizon = new Map<number, [number,number]>();
        faces = faces.filter(({ corners, n }) => {
            if (delta.copy(points[k]).sub(points[corners[0]]).dot(n) <= eps) return true;
            for (let i = 0; i < 3; i++) {
                const a = corners[i], b = corners[(i+1)%3];
                if (!horizon.delete(b*count+a)) horizon.set(a*count+b, [a,b]);
            }
            return false;
        });
        if (!horizon.size) invalid(null, `branch ${owner[k]} has an unresolved hull corner`);
        for (const [a,b] of horizon.values()) faces.push(face(a,b,k));
    }
    // Remove only the port disks. Restoring their directed boundaries must
    // cancel every exposed edge once. Never leave a partial or filled opening.
    const sides = faces.filter(({corners:[a,b,c]}) => owner[a] !== owner[b] || owner[b] !== owner[c]);
    const edges = new Set<number>();
    function edge(a: number, b: number): void {
        if (edges.has(a*count+b)) invalid(null, "duplicate branch hull edge");
        edges.add(a*count+b);
    }
    for (const {corners:[a,b,c]} of sides) { edge(a,b); edge(b,c); edge(c,a); }
    let offset = 0;
    for (const {points: ring} of ports) {
        for (let i = 0; i < ring.length; i++) edge(offset+i,offset+(i+1)%ring.length);
        offset += ring.length;
    }
    for (const key of edges) if (!edges.has((key%count)*count + Math.floor(key/count))) invalid(null, "incomplete branch hull");
    return { sides, scale };
}

export { branchRing, branchHull };
