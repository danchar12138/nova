import { JointWeights } from "./skin-weights";
import { NovaError } from "../errors";
import { Matrix4, Vector3 } from "../math";
import { attributeValue, type BufferGeometry } from "./geometry";
import { geometrySource } from "./geometry-audit";

/** Shared triangle address for {@link Raycaster} and {@link MeshSurfaceSampler}. Point and geometric normal
 * are in the query space. Vertex indices and weights reference the original geometry, including split seams.
 * Use {@link surfaceAttribute} to read values at this location. */
export interface SurfacePoint {
    geometry: BufferGeometry;
    geometryVersion: number;
    point: Vector3;
    /** Zero-based triangle ordinal in index order. */
    faceIndex: number;
    face: { a: number; b: number; c: number; normal: Vector3 };
    /** Weights of vertices a, b and c, respectively. */
    barycentric: readonly [number, number, number];
}

function invalid(reason: string): never { throw new NovaError("NV-GEOMETRY-0001", reason); }

/** Joint weights (蒙皮权重采样) at a bind-mesh hit, keyed by Skin palette index. Combines repeated joints
 * across all three corners, with no influence limit. Sample the bind mesh before GPU deformation.
 * @example const weights = surfaceSkin(new MeshSurfaceSampler(geometry).sample(0.3,0.5,0.7)); */
export function surfaceSkin(sample: SurfacePoint): Map<number,number> {
    const { geometry, geometryVersion, face: { a,b,c }, barycentric: [u,v,w] } = sample;
    if (geometry.version !== geometryVersion) invalid("surface changed, pick or sample the geometry again");
    const skin = geometry.bakedSkin;
    if (!skin) invalid("expected bind geometry with BufferGeometry.setSkin");
    return new JointWeights().add(skin,a,u).add(skin,b,v).add(skin,c,w);
}

/** Read an original vertex channel at a {@link Raycaster} hit or {@link MeshSurfaceSampler} sample. Float and normalized channels interpolate linearly.
 * Normalized integers decode to [0,1] or [-1,1]. Raw integer identifiers must agree at all three corners
 * unless you choose nearest (largest weight) or linear. For joint weights use {@link surfaceSkin}.
 * NV-GEOMETRY-0001 reports stale addresses, absent channels and ambiguous integer seams.
 * @example
 * const hit = raycaster.intersectObject(mesh)[0]!;
 * const uv = surfaceAttribute(hit, "uv1");
 * const group = surfaceAttribute(hit, "materialId")[0];
 */
export function surfaceAttribute(sample: SurfacePoint, name: string, mode?: "nearest" | "linear"): number[] {
    const { geometry, geometryVersion, face: { a, b, c }, barycentric: [u, v, w] } = sample;
    if (geometry.version !== geometryVersion) return invalid("surface changed, pick or sample the geometry again");
    const attr = geometry.getAttribute(name);
    if (!attr || attr.count !== geometry.vertexCount) return invalid(`expected '${name}' at every vertex`);
    if (mode !== undefined && mode !== "nearest" && mode !== "linear") return invalid("expected nearest or linear interpolation");
    const { array, normalized, itemSize } = attr;
    const continuous = normalized || array instanceof Float32Array;
    const value = (i: number): number => attributeValue(attr, i);
    const result: number[] = [];
    for (let j = 0; j < itemSize; ++j) {
        const x = value(a * itemSize + j), y = value(b * itemSize + j), z = value(c * itemSize + j);
        if (![x, y, z].every(Number.isFinite)) invalid(`non-finite '${name}' on triangle ${sample.faceIndex}`);
        if (mode === "nearest") result.push(u >= v && u >= w ? x : v >= w ? y : z);
        else if (x === y && y === z) result.push(x);
        else if (mode === "linear" || continuous) result.push(x * u + y * v + z * w);
        else invalid(`'${name}' varies on triangle ${sample.faceIndex}, select nearest or linear explicitly`);
    }
    return result;
}

/** Sample a static triangle surface by area. Optional affine transform changes both areas and returned
 * positions. Optional weight multiplies each triangle's area by a nonnegative density. Zero-area and
 * zero-weight triangles have no probability. Construction takes O(triangles) and 8 bytes per triangle
 * for the cumulative table. Each query takes O(log triangles). Rebuild after geometry or density changes.
 * Read channels with {@link surfaceAttribute} on the returned {@link SurfacePoint}.
 * For GPU deformation pass a snapshot from {@link Renderer.readPose} or {@link DeformedGeometry.readPose}.
 * NV-GEOMETRY-0001 rejects invalid input, empty distributions and GPU-only deformation.
 * @example
 * const surface = new MeshSurfaceSampler(geometry, { transform: mesh.matrixWorld });
 * const hit = surface.sample(random.next(), random.next(), random.next());
 * const uv = surfaceAttribute(hit, "uv");
 */
export class MeshSurfaceSampler {
    readonly area: number;
    readonly weightedArea: number;
    readonly degenerateTriangles: number;
    private readonly cumulative: Float64Array;
    private readonly transform?: Matrix4;
    private readonly source: ReturnType<typeof geometrySource>;
    private readonly version: number;

    constructor(readonly geometry: BufferGeometry, options: { transform?: Matrix4; weight?: (faceIndex: number) => number } = {}) {
        this.version = geometry.version;
        this.source = geometrySource(geometry);
        const { position, indices, vertices, source } = this.source;
        if (source === "bindPose") invalid("sample a static source or an explicit deformed snapshot from Renderer.readPose or DeformedGeometry.readPose");
        const n = indices?.length ?? vertices;
        if (!position || position.size !== 3 || !Number.isInteger(vertices) || !vertices || !n || n % 3 ||
            (geometry.index && (geometry.index.itemSize !== 1 || geometry.index.normalized)) || geometry.attributes.position?.normalized)
            invalid("surface sampling requires XYZ positions and complete triangles");
        if (options.transform) {
            this.transform = options.transform.clone();
            const e = this.transform.elements;
            if (!e.every(Number.isFinite) || e[3] || e[7] || e[11] || e[15] !== 1) invalid("expected a finite affine transform");
        }
        this.cumulative = new Float64Array(n / 3);
        let area = 0, weighted = 0, degenerate = 0;
        const a = new Vector3(), b = new Vector3(), c = new Vector3();
        for (let i = 0; i < n / 3; ++i) {
            this.vertex(i * 3, a); this.vertex(i * 3 + 1, b); this.vertex(i * 3 + 2, c);
            const triangle = b.sub(a).cross(c.sub(a)).length() * 0.5;
            const density = options.weight ? options.weight(i) : 1;
            if (!Number.isFinite(triangle) || !Number.isFinite(density) || density < 0) invalid(`invalid surface area or density on triangle ${i}`);
            if (!triangle) degenerate++;
            area += triangle;
            const next = weighted + triangle * density;
            if (triangle > 0 && density > 0 && !(next > weighted)) invalid(`triangle ${i} probability below cumulative precision`);
            this.cumulative[i] = weighted = next;
        }
        if (!(weighted > 0 && Number.isFinite(weighted) && Number.isFinite(area))) invalid("expected finite positive weighted area");
        this.area = area;
        this.weightedArea = weighted;
        this.degenerateTriangles = degenerate;
    }

    private vertex(offset: number, target: Vector3): number {
        const { indices, position, vertices } = this.source;
        const index = indices ? indices[offset] : offset;
        if (!(Number.isInteger(index) && index >= 0 && index < vertices)) invalid(`invalid surface index at ${offset}`);
        const p = position!;
        target.fromArray(p.array, p.offset + index * p.stride);
        if (this.transform) target.applyMatrix4(this.transform);
        return index;
    }

    /** Supply three independent uniform numbers in [0,1) for area sampling. The first selects a triangle,
     * the next two select a point uniformly within it. No global random state is consumed. */
    sample(select: number, u: number, v: number): SurfacePoint {
        if (this.geometry.version !== this.version) invalid("surface changed, rebuild MeshSurfaceSampler");
        if (![select, u, v].every(x => x >= 0 && x < 1 && Number.isFinite(x))) invalid("expected three coordinates in [0,1)");
        let lo = 0, hi = this.cumulative.length - 1;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (this.cumulative[mid] / this.weightedArea <= select) lo = mid + 1;
            else hi = mid;
        }
        const point = new Vector3(), ab = new Vector3(), ac = new Vector3();
        const a = this.vertex(lo * 3, point), b = this.vertex(lo * 3 + 1, ab), c = this.vertex(lo * 3 + 2, ac);
        const r = Math.sqrt(u), wb = r * (1 - v), wc = r * v;
        ab.sub(point); ac.sub(point);
        point.addScaledVector(ab, wb).addScaledVector(ac, wc);
        return { point, faceIndex: lo, geometry: this.geometry, geometryVersion: this.version, barycentric: [1 - r, wb, wc],
            face: { a, b, c, normal: ab.cross(ac).normalize() } };
    }
}
