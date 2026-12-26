import type { DeformedGeometry } from "../anim";
import type { BakedGeometry } from "../assets/gltf";
import { Vector3 } from "../math";
import type { BufferGeometry, TypedArray } from "./geometry";

type Issue = "invalidIndex" | "invalidPosition" | "invalidNormal" | "invalidTangent" | "invalidUv" |
    "degenerate" | "opposedNormals" | "collapsedUv";

/** Counts and first zero-based locations in source data. No score: omitted channels were not checked. */
export interface GeometryAudit {
    source: "attributes" | "baked" | "bindPose";
    vertices: number;
    triangles: number;
    channels: string[];
    layoutErrors: string[];
    normalsCompared: number;
    issues: Partial<Record<Issue, { count: number; first: number; unit: "vertex" | "triangle" }>>;
}

interface Channel { array: TypedArray; offset: number; stride: number; size: number }

// Read the same buffers that go to the renderer. Calling BakedGeometry.getAttribute would split the entire mesh.
/** @internal */
export function geometrySource(g: BufferGeometry) {
    const bind = "isDeformedGeometry" in g ? (g as DeformedGeometry).source : null;
    const source = bind ?? g;
    const packed = "isBakedGeometry" in source ? source as BakedGeometry : null;
    const vertices = packed ? packed.bakedVertices.length / 16 : source.vertexCount;
    const indices = packed ? packed.bakedIndices : source.index?.array;
    function channel(name: string, offset: number, size: number): Channel | undefined {
        if (packed) return { array: packed.bakedVertices, offset, stride: 16, size };
        const attr = source.attributes[name];
        if (attr) return { array: attr.array, offset: 0, stride: attr.itemSize, size: attr.itemSize };
    }
    return { source: (bind ? "bindPose" : packed ? "baked" : "attributes") as GeometryAudit["source"], vertices, indices,
        position: channel("position", 0, 3), normal: channel("normal", 3, 3), uv: channel("uv", 6, 2),
        tangent: channel("tangent", 8, 4), uv1: channel("uv1", 12, 2) };
}

/** Check local geometry (退化三角形、法线、UV) without mutation, GPU readback or materializing baked attributes. O(vertices + indices).
 * Deformed geometry reports its bind pose. Opposing average normals suggest a winding or shading issue, not a repair rule.
 * UV diagnostics use UV0. Missing channels, invalid layouts and untested normals are not passes.
 * @example const report = auditGeometry(new BoxGeometry()); console.log(report.normalsCompared, report.issues);
 */
export function auditGeometry(g: BufferGeometry): GeometryAudit {
    const data = geometrySource(g);
    const { source, vertices, indices, position: p, normal: n, tangent: t, uv } = data;
    const count = indices?.length ?? vertices;
    const report: GeometryAudit = { source, vertices, triangles: Math.floor(count / 3), channels: [], layoutErrors: [], normalsCompared: 0, issues: {} };
    const errors = report.layoutErrors;
    if (!p || !Number.isInteger(vertices) || vertices <= 0) errors.push("missing or incomplete positions");
    if (source === "attributes" && g.index && g.index.itemSize !== 1) errors.push("index needs one component");
    if (count < 3 || count % 3) errors.push("expected complete triangles");
    for (const key of ["position", "normal", "tangent", "uv"] as const) {
        const ch = data[key];
        if (!ch) continue;
        report.channels.push(key);
        const size = key === "uv" ? 2 : 3;
        if (ch.array.length !== vertices * ch.stride || (ch.size !== size && !(key === "tangent" && ch.size === 4))) {
            errors.push(`invalid ${key} size or count`);
        }
    }
    if (!p || errors.length) return report;
    function mark(issue: Issue, unit: "triangle" | "vertex", first: number) {
        const row = report.issues[issue] ??= { count: 0, unit, first };
        row.count++;
    }
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), normal = new Vector3();
    const read = (ch: Channel, i: number, v: Vector3) => v.fromArray(ch.array, i * ch.stride + ch.offset);
    const valid = (v: Vector3) => Number.isFinite(v.lengthSq()) && v.lengthSq() > 0;
    for (let i = 0; i < vertices; i++) {
        if (!Number.isFinite(read(p, i, a).lengthSq())) mark("invalidPosition", "vertex", i);
        if (n && !valid(read(n, i, normal))) mark("invalidNormal", "vertex", i);
        if (t) {
            read(t, i, b);
            const w = t.size === 4 ? t.array[i * t.stride + t.offset + 3] : 1;
            if (!valid(b) || Math.abs(w) !== 1 || (n && valid(normal) && Math.abs(normal.dot(b)) > 1e-3 * Math.sqrt(normal.lengthSq() * b.lengthSq()))) {
                mark("invalidTangent", "vertex", i);
            }
        }
        if (uv) {
            const j = i * uv.stride + uv.offset;
            if (!Number.isFinite(uv.array[j]) || !Number.isFinite(uv.array[j + 1])) mark("invalidUv", "vertex", i);
        }
    }
    const indexOk = (i: number) => Number.isInteger(i) && i >= 0 && i < vertices;
    for (let i = 0; i < count; i += 3) {
        const x = indices ? indices[i] : i, y = indices ? indices[i + 1] : i + 1, z = indices ? indices[i + 2] : i + 2;
        if (!indexOk(x) || !indexOk(y) || !indexOk(z)) { mark("invalidIndex", "triangle", i / 3); continue; }
        read(p, x, a); read(p, y, b).sub(a); read(p, z, c).sub(a);
        const scale = Math.max(b.lengthSq(), c.lengthSq(), b.distanceToSquared(c));
        if (!Number.isFinite(scale)) continue;
        // Compare doubled area against squared longest edge, independent of asset units.
        a.crossVectors(b, c);
        if (a.lengthSq() <= 1e-24 * scale * scale) { mark("degenerate", "triangle", i / 3); continue; }
        if (n && valid(read(n, x, normal)) && valid(read(n, y, b)) && valid(read(n, z, c)) && valid(normal.add(b).add(c))) {
            report.normalsCompared++;
            if (a.dot(normal) < 0) mark("opposedNormals", "triangle", i / 3);
        }
        if (uv) {
            const u = uv.array, r = uv.offset + x * uv.stride, s = uv.offset + y * uv.stride, k = uv.offset + z * uv.stride;
            const det = (u[s] - u[r]) * (u[k+1] - u[r+1]) - (u[k] - u[r]) * (u[s+1] - u[r+1]);
            if (det === 0) mark("collapsedUv", "triangle", i / 3);
        }
    }
    return report;
}
