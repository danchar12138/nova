import { Quaternion } from "../math/quaternion";
import { Vector3 } from "../math/vector";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { branchHull, branchRing } from "./branch-hull";
import { area2, invalid, outlineLoops, triangulateFace, type XY } from "./polygon";

type XYZ = readonly [number, number, number];
type Outline = readonly XY[];
const turn = 2 * Math.PI;

function point([x, y, z]: XYZ): Vector3 {
    if (![x, y, z].every(v => Number.isFinite(Math.fround(v)))) invalid(null, "expected a finite float32 position");
    return new Vector3(x, y, z);
}

// UV splits can share a normal accumulator. Never weld arbitrary coincident positions.
class Surface {
    private positions: number[] = [];
    private uv: number[] = [];
    private normals: Vector3[] = [];
    private indices: number[] = [];
    private groups: number[] = [];
    private previous = 0;
    endFace(): void {
        if (this.previous !== this.indices.length) this.groups.push((this.indices.length - this.previous)/3);
        this.previous = this.indices.length;
    }

    // Topology is independent of UV or normal splits, including at poles and hard edges.
    private topology: number[] = [];

    vertex(p: Vector3, u: number, v: number, vertexId: number, smoothWith?: number): number {
        this.topology.push(vertexId);
        const id = this.normals.length;
        this.positions.push(p.x, p.y, p.z);
        this.uv.push(u, v);
        this.normals.push(smoothWith === undefined ? new Vector3() : this.normals[smoothWith]);
        return id;
    }

    triangle(a: number, b: number, c: number): void { this.indices.push(a, b, c); }

    finish(outward = false): BufferGeometry {
        const positions = new Float32Array(this.positions), uv = new Float32Array(this.uv), ids = this.indices;
        if (!positions.every(Number.isFinite) || !uv.every(Number.isFinite)) invalid(null, "surface exceeds float32 range");
        const a = new Vector3(), ab = new Vector3(), ac = new Vector3(), normal = new Vector3();
        const origin = new Vector3().fromArray(positions);
        const original = new Vector3(), v = new Vector3(), w = new Vector3();
        let volume6 = 0;
        for (let i = 0; i < ids.length; i += 3) {
            const x = ids[i], y = ids[i + 1], z = ids[i + 2];
            a.fromArray(positions, x * 3);
            ab.fromArray(positions, y * 3).sub(a);
            ac.fromArray(positions, z * 3).sub(a);
            normal.crossVectors(ab, ac);
            const area = normal.length();
            if (!(area > 0)) invalid(null, `triangle ${i / 3} collapses at float32 precision`);
            // Rounding can invert a narrow triangle even when all three vertices remain distinct.
            original.fromArray(this.positions, x * 3);
            v.fromArray(this.positions, y * 3).sub(original);
            w.fromArray(this.positions, z * 3).sub(original);
            if (v.cross(w).dot(normal) <= 0) invalid(null, `triangle ${i / 3} loses orientation at float32 precision`);
            const du = uv[2*y] - uv[2*x], dv = uv[2*y+1] - uv[2*x+1];
            if (du * (uv[2*z+1] - uv[2*x+1]) === dv * (uv[2*z] - uv[2*x])) invalid(null, `triangle ${i / 3} has collapsed UVs`);
            if (outward) volume6 += a.sub(origin).dot(normal);
            // Corner weights remove bias from a planar quad's diagonal or irregular spacing.
            normal.divideScalar(area);
            const dot = ab.dot(ac);
            this.normals[x].addScaledVector(normal, Math.atan2(area, dot));
            this.normals[y].addScaledVector(normal, Math.atan2(area, ab.lengthSq() - dot));
            this.normals[z].addScaledVector(normal, Math.atan2(area, ac.lengthSq() - dot));
        }
        if (outward && !volume6) invalid(null, "closed surface has zero signed volume");
        const flip = outward && volume6 < 0;
        if (flip) for (let i = 0; i < ids.length; i += 3) [ids[i+1], ids[i+2]] = [ids[i+2], ids[i+1]];
        const normals = new Float32Array(positions.length);
        for (let i = 0; i < this.normals.length; i++) {
            const n = this.normals[i], length = n.length();
            if (!(length > 0)) invalid(null, `undefined normal at vertex ${i}`);
            const scale = (flip ? -1 : 1) / length;
            normals[3*i] = n.x * scale; normals[3*i+1] = n.y * scale; normals[3*i+2] = n.z * scale;
        }
        const geometry = new BufferGeometry().setAttribute("position", new BufferAttribute(positions, 3))
            .setAttribute("vertexId", new BufferAttribute(new Uint32Array(this.topology), 1))
            .setAttribute("normal", new BufferAttribute(normals, 3)).setAttribute("uv", new BufferAttribute(uv, 2)).setIndex(ids);
        geometry.polygonTriangles = Uint32Array.from(this.groups);
        return geometry;
    }
}

function section(outline: Outline, holes: readonly Outline[]) {
    const rings = [outline, ...holes], loops = outlineLoops(rings), points = rings.flat();
    const [ox, oy] = points[0];
    const triangles = triangulateFace(points.map(([x, y]) => [x - ox, y - oy]), loops, 0);
    return { points, loops, triangles };
}

/** Triangulate a simple 2D outline with disjoint interior holes (多孔轮廓三角剖分).
 * Omit repeated endpoints. Either winding works. CCW indices reference the original outline
 * then holes in input order. Concave and perforated caps improve interior diagonals after ear clipping.
 * Boundary edges and original points are preserved. Invalid boundaries throw NV-GEOMETRY-0001.
 * @example const ids = triangulate([[0,0],[2,0],[2,1],[0,1]]);
 */
export function triangulate(outline: Outline, holes: readonly Outline[] = []): number[] {
    return section(outline, holes).triangles;
}

function planar(g: Surface, ids: number[], tri: number[], flip: boolean): void {
    for (let i = 0; i < tri.length; i += 3) {
        const a = ids[tri[i]], b = ids[tri[i+1]], c = ids[tri[i+2]];
        if (flip) g.triangle(a,c,b); else g.triangle(a,b,c);
    }
    g.endFace();
}

/** Extrude an XY polygon along +Z by positive metres (挤出, 通孔). Rings omit the repeated end.
 * Flat walls use perimeter and depth in metres. Caps default on and use XY. For editable faces use {@link EditableMesh.extrude}.
 * @example const g = extrude([[0,0],[3,0],[3,3],[0,3]], 0.2, { holes: [[[1,1],[2,1],[1,2]]] });
 */
export function extrude(outline: Outline, depth: number, options: { caps?: boolean; holes?: readonly Outline[] } = {}): BufferGeometry {
    if (!(depth > 0 && Number.isFinite(depth))) invalid(null, "depth must be positive and finite (metres)");
    const { points, loops, triangles } = section(outline, options.holes ?? []);
    const g = new Surface();
    for (const loop of loops) {
        let u = 0;
        for (const [i, id] of loop.entries()) {
            const j = loop[(i + 1) % loop.length];
            const [x, y] = points[id], [s, t] = points[j];
            const next = u + Math.hypot(s - x, t - y);
            const a = g.vertex(new Vector3(x, y, 0), u, 0, id), b = g.vertex(new Vector3(s, t, 0), next, 0, j);
            const c = g.vertex(new Vector3(s, t, depth), next, depth, points.length + j);
            const d = g.vertex(new Vector3(x, y, depth), u, depth, points.length + id);
            g.triangle(a, b, c); g.triangle(a, c, d); g.endFace();
            u = next;
        }
    }
    if (options.caps !== false) for (const z of [0, depth]) {
        planar(g, points.map(([x,y], i) => g.vertex(new Vector3(x,y,z), x, y, z ? points.length + i : i)), triangles, z === 0);
    }
    return g.finish();
}

function fractions(points: Vector3[], loop: boolean): number[] {
    const d = [0];
    for (let i = 1; i < points.length + Number(loop); i++) {
        const length = points[i-1].distanceTo(points[i % points.length]);
        if (!length) invalid(null, `collapsed edge ${i-1}, omit repeated endpoints`);
        d.push(d[i-1] + length);
    }
    return d.map(x => x / d[d.length - 1]);
}

function cap(g: Surface, ring: Vector3[], row: number): void {
    const end = row > 0;
    const normal = new Vector3(), local = ring.map(p => p.clone().sub(ring[0]));
    let size = 0;
    for (let i = 1; i < ring.length; i++) {
        normal.add(new Vector3().crossVectors(local[i-1], local[i]));
        size = Math.max(size, local[i].length());
    }
    if (!normal.length()) invalid(null, "cap has no oriented area");
    normal.normalize();
    const u = local[1].clone().normalize(), v = normal.clone().cross(u);
    const xy = local.map((p, i): XY => {
        if (Math.abs(normal.dot(p)) > size * 1e-8) invalid(null, `non-planar cap at corner ${i}`);
        return [p.dot(u), p.dot(v)];
    });
    const tri = triangulateFace(xy, [xy.map((_, i) => i)], end ? 1 : 0);
    planar(g, xy.map(([x,y], i) => g.vertex(ring[i], x, y, row * ring.length + i)), tri, end);
}

// Each column is a profile corner. A seam splits UVs, a crease additionally splits normals.
function grid(g: Surface, u: number[], v: number[], sample: (r: number, c: number) => Vector3,
              closed: boolean, loop: boolean, sharp: readonly number[] = [], poles: number[] = [], flip = false): void {
    const last = u.length - 1, steps = v.length - 1;
    const crease = new Set(sharp);
    for (const c of crease) if (!Number.isInteger(c) || c < (closed ? 0 : 1) || c >= last) invalid(null, `invalid crease ${c}`);
    const first: number[] = [];
    let previous: number[] = [];
    for (let r = 0; r <= steps; r++) {
        const row: number[] = [];
        const add = (c: number): number => {
            const j = closed && c === last ? 0 : c;
            const k = loop && r === steps ? 0 : r;
            const p = sample(k, j);
            if (poles.includes(c)) {
                // A single triangle per angular sector, with its pole UV at the middle of the sector.
                const s = c === 0 ? r - 1 : r;
                if (s < 0 || s === steps) return -1;
                const id = g.vertex(p, u[c], (s + 0.5) / steps, c, loop && s ? first[row.length] : undefined);
                if (!s) first[row.length] = id;
                return id;
            }
            const shared = loop && r === steps ? first[row.length] : closed && c === last && !crease.has(0) ? row[0] : undefined;
            const id = g.vertex(p, u[c], v[r], k * (closed ? last : last + 1) + j, shared);
            if (!r) first[row.length] = id;
            return id;
        };
        for (let c = 0; c < last; c++) {
            if (c === 0 || crease.has(c)) row.push(add(c));
            else row.push(row[row.length - 1]);
            row.push(add(c + 1));
        }
        if (r) for (let c = 0; c < last; c++) {
            const a = previous[2*c], b = row[2*c], d = previous[2*c+1], e = row[2*c+1];
            if (!poles.includes(c)) g.triangle(a, flip ? d : b, flip ? b : d);
            if (!poles.includes(c+1)) g.triangle(d, flip ? e : b, flip ? b : e);
            g.endFace();
        }
        previous = row;
    }
}

/** Revolve (radius, height) in metres around +Y (旋转体, 车削), from +Z towards +X.
 * Radii are positive except at either endpoint. Start and length are radians, default one full turn.
 * `sharp` lists profile indices for hard edges. Partial turns have open ends. UV uses angle then profile arc length.
 * Use {@link EditableMesh.fromGeometry} for local edits of closed solids.
 * @example const g = lathe([[0,0],[1,0],[1,2],[0,2]], 64, { sharp: [1,2] });
 */
export function lathe(profile: Outline, segments = 24, options: { phiStart?: number; phiLength?: number; sharp?: readonly number[] } = {}): BufferGeometry {
    const start = options.phiStart ?? 0, length = options.phiLength ?? turn;
    if (!Number.isSafeInteger(segments) || segments < 1 || !Number.isFinite(start) || !(length > 0 && length <= turn) || length / segments >= Math.PI)
        invalid(null, "lathe needs finite angles and positive segments spanning less than pi each");
    if (profile.length < 2) invalid(null, "lathe needs two or more points");
    const poles: number[] = [];
    const points = profile.map(([radius, y], i) => {
        if (radius === 0 && (i === 0 || i === profile.length - 1)) poles.push(i);
        else if (!(radius > 0)) invalid(null, `invalid radius at profile corner ${i}`);
        return point([radius, y, 0]);
    });
    if (poles.length === profile.length) invalid(null, "profile lies on the axis");
    if (segments * (2 * (profile.length - 1) - poles.length) * 3 > 0xffffffff) invalid(null, "lathe exceeds index array capacity");
    const g = new Surface(), v = Array.from({length: segments + 1}, (_, i) => i / segments);
    const angles = v.map(t => start + t * length), sin = angles.map(Math.sin), cos = angles.map(Math.cos);
    grid(g, fractions(points, false), v, (r, c) => {
        const [radius, y] = profile[c];
        return new Vector3(radius * sin[r], y, radius * cos[r]);
    }, false, length === turn, options.sharp, poles);
    const geometry = g.finish();
    const uv = geometry.getAttribute("uv")!.array;
    for (let i = 0; i < uv.length; i += 2) [uv[i], uv[i+1]] = [uv[i+1], uv[i]];
    return geometry;
}

// Join two unrolled perimeters in order of edge midpoints. Each step consumes
// one input edge and contributes one triangle, including at the two UV cuts.
function bridgeBranch(g: Surface, a: number[], b: number[], u: number[], v: number[]): void {
    let i = 0, j = 0;
    while (i+1 < a.length || j+1 < b.length) {
        if (j+1 === b.length || (i+1 < a.length && u[i]+u[i+1] <= v[j]+v[j+1])) {
            g.triangle(a[i], a[i+1], b[j]);
            i++;
        } else {
            g.triangle(a[i], b[j+1], b[j]);
            j++;
        }
        g.endFace();
    }
}

/** Join three or more branches around a convex hub (分支接缝). Each arm contains one or more
 * strictly convex planar rings in metres, from the hub outwards. Omit repeated endpoints.
 * Either winding works. Align corner zero along each arm for the UV cut. Ring counts may differ.
 * Each first ring must support the hub with all other ports strictly behind its plane.
 * Consecutive sections must separate each other. Check arm clearance and twist separately.
 * A single ring gives a bare opening. `caps` (default false) closes only the outer ends with hard normals.
 * UV0 packs six hub projections, perimeter × centre distance per arm and optional cap charts
 * into a square grid. Chart splits share vertexId and angle-weighted normals except at caps.
 * For P total first-ring corners (max 2048) and N total corners, O(P² + N) time, O(N) space.
 * @example const g = branchJunction([[inlet], [leftBase, leftTip], [rightBase, rightTip]]);
 */
export function branchJunction(arms: readonly (readonly (readonly XYZ[])[])[], options: { caps?: boolean } = {}): BufferGeometry {
    if (arms.length < 3) invalid(null, "branch junction needs at least three arms");
    const portCorners = arms.reduce((n, arm) => n + (arm[0]?.length ?? 0), 0);
    if (portCorners > 2048) invalid(null, `branch hull needs ${portCorners} port corners, maximum 2048`);
    const rows = arms.map((arm, i) => {
        if (!arm.length || !arm[0].length) invalid(null, `branch ${i} needs a port ring`);
        return arm.map(row => row.map(point));
    });
    const center = new Vector3();
    for (const [ring] of rows) for (const p of ring) center.addScaledVector(p, 1/(ring.length*arms.length));
    const branches = rows.map((arm, i) => {
        let inside = center;
        return arm.map((row, j) => {
            const ring = branchRing(row, inside, i, j);
            inside = ring.center;
            return ring;
        });
    });
    const ports = branches.map(arm => arm[0]), { sides, scale } = branchHull(ports);
    const points = ports.flatMap(port => port.points), g = new Surface();
    const width = Math.ceil(Math.sqrt(6 + arms.length * (options.caps ? 2 : 1)));
    const tile = (k: number, t: number) => (k%width + (1+62*t)/64)/width;
    const smooth: number[] = [];
    function vertex(p: Vector3, id: number, chart: number, u: number, v: number, hard = false) {
        const index = g.vertex(p, tile(chart,u), tile(Math.floor(chart/width),v), id, hard ? undefined : smooth[id]);
        if (!hard) smooth[id] ??= index;
        return index;
    }
    // Dominant-axis projection keeps at least 1/sqrt(3) of each facet's area.
    // Each signed axis sees a single convex sheet. Reuse adjacent chart corners.
    const charts = Array.from({length:6}, () => new Map<number, number>());
    for (const {corners, n} of sides) {
        const normal = n.toArray();
        let axis = 0;
        for (let k = 1; k < 3; k++) if (Math.abs(normal[k]) > Math.abs(normal[axis])) axis = k;
        const sign = Math.sign(normal[axis]), chart = 2*axis + Number(sign < 0), ids = charts[chart];
        const [a,b,c] = corners.map(id => {
            const old = ids.get(id);
            if (old !== undefined) return old;
            const d = points[id].clone().sub(points[0]).divideScalar(2*scale).toArray();
            const index = vertex(points[id], id, chart, 0.5 + sign*d[(axis+1)%3], 0.5 + d[(axis+2)%3]);
            ids.set(id, index);
            return index;
        });
        g.triangle(a,b,c);
        g.endFace();
    }
    let portOffset = 0, next = points.length;
    for (const [i, arm] of branches.entries()) {
        let offset = portOffset;
        portOffset += arm[0].points.length;
        if (arm.length > 1) {
            const v = fractions(arm.map(r => r.center), false);
            let previous: number[] = [], lastU: number[] = [];
            for (const [j, ring] of arm.entries()) {
                if (j) {
                    const prev = arm[j-1];
                    if (ring.points.some(p => prev.axis.dot(p.clone().sub(prev.center)) <= 0) ||
                        prev.points.some(p => ring.axis.dot(p.clone().sub(ring.center)) >= 0))
                        invalid(null, `branch ${i} rings ${j-1} and ${j} must be separated and advance outwards`);
                    offset = next;
                    next += ring.points.length;
                }
                const u = fractions(ring.points, true);
                const row = u.map((t, k) => {
                    const c = k%ring.points.length;
                    return vertex(ring.points[c], offset+c, 6+i, t, v[j]);
                });
                if (j) bridgeBranch(g, previous, row, lastU, u);
                previous = row;
                lastU = u;
            }
        }
        if (options.caps) {
            const { uv, points: rim } = arm[arm.length-1];
            const tri = triangulateFace(uv, [rim.map((_,k) => k)], i);
            planar(g, uv.map(([u,v],k) => vertex(rim[k], offset+k, 6+arms.length+i, u,v,true)), tri, false);
        }
    }
    return g.finish();
}

/** Loft corresponding 3D profile corners (放样). `closed` joins each profile by default. `loop` joins
 * last row to first, without repeating endpoints. `caps` requires planar simple end rings and no loop.
 * Capped solids face out. Open side winding follows path tangent × profile edge. U follows the first
 * profile's arc length, V the row fraction. `sharp` lists hard profile corners. No global intersection test.
 * Use {@link EditableMesh.fromGeometry} for local edits of closed solids.
 * @example const g = loft([[[0,0,0],[1,0,0]], [[0,1,0],[1,1,1]]], {closed:false});
 */
export function loft(rings: readonly (readonly XYZ[])[], options: { closed?: boolean; caps?: boolean; loop?: boolean; sharp?: readonly number[] } = {}): BufferGeometry {
    const closed = options.closed ?? true, loop = options.loop ?? false, m = rings[0]?.length ?? 0;
    if (rings.length < (loop ? 3 : 2) || m < (closed ? 3 : 2)) invalid(null, "too few loft rows or corners");
    if (options.caps && (!closed || loop)) invalid(null, "caps require closed profiles and an open path");
    const rows = rings.map((ring, i) => {
        if (ring.length !== m) invalid(null, `loft row ${i} needs ${m} corners`);
        return ring.map(point);
    });
    const g = new Surface(), steps = rows.length - Number(!loop);
    const v = Array.from({length: steps + 1}, (_, i) => i / steps);
    grid(g, fractions(rows[0], closed), v, (i, j) => rows[i][j], closed, loop, options.sharp);
    if (options.caps) {
        cap(g, rows[0], 0);
        cap(g, rows[steps], steps);
    }
    return g.finish(options.caps || (closed && loop));
}

/** Sweep options. Distances are metres and all angles are radians. */
export interface SweepOptions {
    /** Join last path point to first and distribute residual frame rotation by distance. Omit repeated endpoints. */
    loop?: boolean;
    /** Close both ends of an open path (default true). Incompatible with loop. */
    caps?: boolean;
    /** Initial profile +X projected onto the section plane. Defaults to world X, or Y near parallel. */
    axis?: XYZ;
    /** Vary the XY cross section at each normalized arc length before scale and twist. Return a simple
     * outline with the same corner count, winding and correspondence. Base profile sets UV spacing.
     * Loop endpoints must agree. Validate clearance along sharp bends separately. */
    section?: (t: number, base: Outline) => Outline;
    /** Positive uniform section scale at normalized arc length t. Closed paths require matching endpoints. */
    scale?: (t: number) => number;
    /** Additional rotation about the forward tangent at normalized arc length t. Closed paths require whole turns. */
    twist?: (t: number) => number;
    /** Profile corner indices with independent normals on each side (hard edges). */
    sharp?: readonly number[];
}

/** Sweep an arbitrary simple XY profile along a 3D polyline (路径扫掠, 截面, 扭转).
 * Use metres and omit repeated endpoints. Profiles accept either winding. Parallel transport uses
 * bisectors of adjacent unit directions. Samples occur at path vertices. Side UVs use normalized
 * profile and path distances. Caps use local metric XY. Reversals and collapsed triangles throw
 * NV-GEOMETRY-0001. Supply enough path samples for the twist and check clearance for self-intersections.
 * Use loft for direct control of every corner. {@link EditableMesh.fromGeometry} reads the shared vertexId channel for local edits.
 * @example const g = sweep([[-1,-1],[1,-1],[1,1],[-1,1]], [[0,0,0],[0,0,4]], {sharp:[0,1,2,3], scale:t=>1-t/2});
 */
export function sweep(profile: Outline, path: readonly XYZ[], options: SweepOptions = {}): BufferGeometry {
    const loop = options.loop ?? false, caps = options.caps ?? !loop;
    if (caps && loop) invalid(null, "a loop has no ends to cap");
    if (path.length < (loop ? 3 : 2)) invalid(null, "too few path points");
    const tri = triangulate(profile), points = path.map(point), n = points.length;
    const u = fractions(profile.map(([x,y]) => point([x,y,0])), true), v = fractions(points, loop);
    const segments = v.slice(1).map((_, i) => points[(i+1) % n].clone().sub(points[i]).normalize());
    const tangent = points.map((_, i) => {
        if (!loop && i === 0) return segments[0];
        if (!loop && i === n - 1) return segments[i-1];
        const t = segments[(i+n-1) % n].clone().add(segments[i]);
        if (t.lengthSq() < 1e-16) invalid(null, `path reverses at point ${i}`);
        return t.normalize();
    });
    const t0 = tangent[0], axis = options.axis ? point(options.axis) : Math.abs(t0.x) < 0.99 ? new Vector3(1,0,0) : new Vector3(0,1,0);
    axis.normalize();
    axis.addScaledVector(t0, -axis.dot(t0));
    if (axis.lengthSq() < 1e-16) invalid(null, "profile axis must not be parallel to path");
    const x = [axis.normalize()], q = new Quaternion();
    for (let i = 1; i < v.length; i++) {
        const a = tangent[i-1], b = tangent[i % n];
        if (1 + a.dot(b) < 1e-8) invalid(null, `ambiguous tangent reversal on segment ${i-1}`);
        const transported = x[i-1].clone().applyQuaternion(q.setFromUnitVectors(a, b));
        x.push(transported.addScaledVector(b, -transported.dot(b)).normalize());
    }
    const correction = loop ? Math.atan2(t0.dot(x[n].clone().cross(x[0])), x[n].dot(x[0])) : 0;
    const scales = v.map(t => options.scale ? options.scale(t) : 1);
    const rolls = v.map(t => options.twist ? options.twist(t) : 0);
    if (!scales.every(s => s > 0 && Number.isFinite(s)) || !rolls.every(Number.isFinite)) invalid(null, "expected positive finite scale and finite twist");
    if (loop && (Math.abs(scales[n] - scales[0]) > 1e-10 * scales[0] || Math.abs(Math.sin((rolls[n] - rolls[0]) / 2)) > 1e-10))
        invalid(null, "scale and twist must match at loop endpoints modulo full turns");
    const sections = options.section ? v.map((t,i) => {
        const ring = options.section!(t,profile);
        if (ring.length !== profile.length || Math.sign(area2(ring)) !== Math.sign(area2(profile)))
            invalid(null, `sweep section ${i} needs matching corner count and winding`);
        const outline = ring.map(([a,b]): XY => [a,b]);
        return {outline, triangles:triangulate(outline)};
    }) : undefined;
    if (sections && loop && sections[n].outline.some(([a,b],j) => a !== sections[0].outline[j][0] || b !== sections[0].outline[j][1]))
        invalid(null, "sweep sections must match at loop endpoints");
    const ringAt = (i: number) => sections?.[i].outline ?? profile;
    const y = tangent.map((t, i) => {
        x[i].applyQuaternion(q.setFromAxisAngle(t, rolls[i] + correction * v[i])).multiplyScalar(scales[i]);
        return t.clone().cross(x[i]);
    });
    const sample = (i: number, j: number) => points[i].clone().addScaledVector(x[i], ringAt(i)[j][0]).addScaledVector(y[i], ringAt(i)[j][1]);
    const g = new Surface();
    grid(g, u, v, sample, true, loop, options.sharp, [], area2(profile) > 0);
    if (caps) for (const i of [0,n-1]) {
        planar(g, ringAt(i).map(([a,b], j) => g.vertex(sample(i,j), a * scales[i], b * scales[i], i * profile.length + j)), sections?.[i].triangles ?? tri, i === 0);
    }
    return g.finish();
}

/** Circular sweep (管道). Radius in positive metres, constant or sampled at normalized arc length.
 * Open paths have caps by default. Use {@link sweep} for custom profiles and twist. Edit capped tubes with {@link EditableMesh.fromGeometry}.
 * @example const g = tube([[0,0,0],[0,1,0],[1,2,0]], t => 0.2 - 0.1*t, 32);
 */
export function tube(path: readonly XYZ[], radius: number | ((t: number) => number), sides = 8,
                     options: Pick<SweepOptions, "loop" | "caps" | "axis"> = {}): BufferGeometry {
    if (!Number.isSafeInteger(sides) || sides < 3) invalid(null, "tube requires at least three sides");
    if (sides * Math.max(1, path.length - 1) * 6 > 0xffffffff) invalid(null, "tube exceeds index array capacity");
    const circle = Array.from({length: sides}, (_, i): XY => [Math.cos(turn*i/sides), Math.sin(turn*i/sides)]);
    return sweep(circle, path, {...options, scale: typeof radius === "number" ? () => radius : radius});
}
