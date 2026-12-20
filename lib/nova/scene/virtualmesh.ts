// Virtualized geometry in the scene (PLAN 12.11 P8): a container of cluster DAGs (`VirtualGeometry`) and instances of its meshes (`VirtualMesh`).
import { native } from "nova-native";
import type { VgBenchResult } from "nova-native";
import type { GpuBuffer } from "../gpu";
import { NovaError } from "../errors";
import { Matrix4, Sphere, Vector3 } from "../math";
import { DoubleSide, Material, MeshStandardMaterial } from "./material";
import { Object3D } from "./object3d";
import { BufferAttribute, BufferGeometry, type TypedArray } from "./geometry";
import { InstancedMesh } from "./mesh";
import { displaceGeometry, type DisplaceOptions, type DisplaceStats } from "./displace";

function attributeFloats(attribute: BufferAttribute, items: number): Float32Array {
    const out = new Float32Array(attribute.count * items);
    for (let i = 0; i < attribute.count; i++) {
        out[i * items] = attribute.getX(i);
        out[i * items + 1] = attribute.getY(i);
        if (items > 2) out[i * items + 2] = attribute.getZ(i);
    }
    return out;
}

// One interleaved block per mesh. No optional data is allocated for meshes using only the base NVG1 layout.
function rasterAttributes(g: BufferGeometry, count: number, mesh: number): { mask: number; data: Float32Array } {
    const uv = g.getAttribute("uv1"), color = g.getAttribute("color"), tangent = g.getAttribute("tangent");
    if (uv && uv.itemSize !== 2) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${mesh} uv1 needs two components`);
    for (const [name, attr] of [["color", color], ["tangent", tangent]] as const) {
        if (attr && attr.itemSize !== 3 && attr.itemSize !== 4) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${mesh} ${name} needs three or four components`);
    }
    const mask = (uv ? 1 : 0) | (color ? 2 : 0) | (tangent ? 4 : 0);
    const stride = (uv ? 2 : 0) + (color ? 4 : 0) + (tangent ? 4 : 0);
    const data = new Float32Array(count * stride);
    const scale = color?.array instanceof Uint8Array ? 1 / 255 : color?.array instanceof Uint16Array ? 1 / 65535 : 1;
    let at = 0;
    for (let i = 0; stride && i < count; i++) {
        if (uv) { data[at++] = uv.getX(i); data[at++] = uv.getY(i); }
        if (color) {
            data[at++] = color.getX(i) * scale; data[at++] = color.getY(i) * scale; data[at++] = color.getZ(i) * scale;
            data[at++] = color.itemSize === 4 ? color.array[i * 4 + 3]! * scale : 1;
        }
        if (tangent) {
            data[at++] = tangent.getX(i); data[at++] = tangent.getY(i); data[at++] = tangent.getZ(i);
            data[at++] = tangent.itemSize === 4 ? tangent.array[i * 4 + 3]! : 1;
        }
    }
    return { mask, data };
}

function concatFloats(parts: readonly Float32Array[]): Float32Array {
    if (parts.length === 1) return parts[0]!;
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

/** Description of a procedural mesh baked by {@link VirtualGeometry.bake}. */
export interface ProceduralMeshSource {
    /** "rock" (noisy sphere), "knot" (torus knot) or "terrain" (height field patch). */
    kind: "rock" | "knot" | "terrain";
    /** Unsigned 32-bit generation seed. */
    seed: number;
    /** Requested finest triangles, an integer from 8 to 4294967295. The generated count can differ. */
    triangles: number;
}

/** Summary of one mesh of a container. */
export interface VirtualMeshInfo {
    center: [number, number, number];
    radius: number;
    boundsMin: [number, number, number];
    boundsMax: [number, number, number];
    clusterStart: number;
    clusterCount: number;
    rootCluster: number;
    pageStart: number;
    pageCount: number;
    pinnedPages: number;
    /** Triangles of the finest level. */
    triangles: number;
    /** Levels of the cluster hierarchy. */
    levels: number;
}

/**
 * A container (`.nvg`) of meshes stored as cluster hierarchies: every mesh is a DAG of clusters of up to 128 triangles whose coarser levels are
 * simplified merges of the finer ones, stored in 128 KB pages that are streamed on demand. Containers live under `<project>/.nova/`.
 *
 * @example
 * const geo = VirtualGeometry.bake(".nova/vg/rocks.nvg", [{ kind: "rock", seed: 1, triangles: 500_000 }]);
 * scene.add(new VirtualMesh(geo, 0, new MeshStandardMaterial()));
 */
export class VirtualGeometry {
    readonly id: number;
    readonly path: string;
    readonly meshCount: number;
    readonly clusterCount: number;
    readonly childCount: number;
    readonly pageCount: number;
    readonly pageBytes: number;
    /** Triangles of the finest level of all meshes. */
    readonly triangles: number;
    readonly fileBytes: number;
    readonly meshes: VirtualMeshInfo[];
    /** The procedural meshes this container was baked from by {@link bake} in this session (the ray tracer's proxies are built from them); empty after {@link open}. */
    sources: readonly ProceduralMeshSource[] = [];
    /** @internal The authored meshes this container was baked from by {@link bakeMeshes} in this session (the ray tracer's proxies are simplified from them). */
    authored: readonly ({ positions: Float32Array; indices: Uint32Array; normals: Float32Array | null; attributes?: Readonly<Record<string, BufferAttribute>> } | undefined)[] = [];
    private open = true;

    private constructor(path: string) {
        const info = native.vgOpen(path);
        this.id = info.id!;
        this.path = path;
        this.meshCount = info.meshCount!;
        this.clusterCount = info.clusterCount!;
        this.childCount = info.childCount!;
        this.pageCount = info.pageCount!;
        this.pageBytes = info.pageBytes!;
        this.triangles = info.triangles!;
        this.fileBytes = info.fileBytes!;
        const raw = native.vgTable(this.id, "meshes");
        const f = new Float32Array(raw), u = new Uint32Array(raw);
        this.meshes = [];
        for (let i = 0; i < this.meshCount; i++) {
            const o = i * 20;
            this.meshes.push({
                center: [f[o]!, f[o + 1]!, f[o + 2]!], radius: f[o + 3]!, boundsMin: [f[o + 4]!, f[o + 5]!, f[o + 6]!], boundsMax: [f[o + 8]!, f[o + 9]!, f[o + 10]!],
                clusterStart: u[o + 7]!, clusterCount: u[o + 11]!, rootCluster: u[o + 12]!, pageStart: u[o + 13]!, pageCount: u[o + 14]!, pinnedPages: u[o + 15]!,
                triangles: u[o + 16]!, levels: u[o + 17]!,
            });
        }
    }

    /**
     * Opens existing NVG1 raster data. The file has no full ray source. For reference, hybrid or pt rendering use the
     * container returned by {@link bakeMeshes} or {@link bake} with the project's source data instead.
     */
    static open(path: string): VirtualGeometry {
        return new VirtualGeometry(path);
    }

    /**
     * Builds procedural meshes and opens the content-keyed container. Use the returned `path` for the actual file.
     * The key includes the ordered kinds, seeds, triangle requests and compression, but not the worker count.
     * `path` must be under `<project>/.nova/`.
     */
    static bake(path: string, sources: readonly ProceduralMeshSource[], options: { compress?: boolean; threads?: number } = {}): VirtualGeometry {
        for (const [i, source] of sources.entries()) {
            if (!Number.isInteger(source.seed) || source.seed < 0 || source.seed > 0xffffffff ||
                !Number.isInteger(source.triangles) || source.triangles < 8 || source.triangles > 0xffffffff) {
                throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bake: source ${i} needs a uint32 seed and a uint32 triangle target of at least 8`);
            }
        }
        const result = native.vgBakeProcedural(
            path, sources.map((s) => s.kind), sources.map((s) => s.seed), sources.map((s) => s.triangles), options.compress ?? true, options.threads ?? 0,
        );
        if (!result.cached) console.log(`virtual geometry: baked ${result.meshes} meshes, ${(result.triangles! / 1e6).toFixed(1)}M triangles, ${(result.bytes! / 1e6).toFixed(0)} MB in ${result.seconds!.toFixed(1)} s`);
        const geometry = new VirtualGeometry(result.path!);
        geometry.sources = sources.map((x) => ({ ...x }));
        return geometry;
    }

    /**
     * Builds the meshes you already have (an imported glTF, generated geometry) into a container and opens it; this is how authored content gets
     * the cluster hierarchy, the streaming and the culling of virtual geometry. Each geometry needs `position` (float3), with optional triangle indices; `normal` and `uv`
     * are retained per mesh. Missing normals are computed and missing raster UVs are zero. UV0 must be a finite pair in the binary16 range [-65504, 65504]. Mesh `i` of the container is `geometries[i]`.
     * Ray meshes retain a snapshot of each source attribute, including uv1, color, tangent and project attributes, in this bake session.
     * Simplified ray proxies copy each attribute through the simplifier's original-vertex mapping. The raster container preserves UV0, UV1, color and tangent, not the full source snapshot.
     * The file name gets a hash of the content, so editing a mesh bakes a new container (the old file stays; delete `.nova/vg` to clean up).
     * `path` must be under `<project>/.nova/`. The ray tracer gets a coarse copy of every mesh.
     *
     * @example
     * // Source attributes are carried into the full reference mesh and simplified ray proxies.
     * const geo = VirtualGeometry.bakeMeshes(".nova/vg/torus.nvg", [new TorusKnotGeometry(1, 0.3, 400, 64)]);
     * scene.add(new VirtualMesh(geo, 0, new MeshStandardMaterial()));
     */
    static bakeMeshes(path: string, geometries: readonly BufferGeometry[], options: { compress?: boolean; threads?: number } = {}): VirtualGeometry {
        if (geometries.length === 0) throw new NovaError("NV-ASSET-0001", "VirtualGeometry.bakeMeshes needs at least one geometry");
        const parts = geometries.map((g, i) => {
            const position = g.getAttribute("position");
            if (!position || position.itemSize !== 3) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${i} has no position attribute`);
            const count = position.count;
            for (const [name, attribute] of Object.entries(g.attributes)) {
                if (attribute.count !== count) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${i} attribute ${name} has ${attribute.count} vertices, expected ${count}`);
            }
            const normal = g.getAttribute("normal");
            if (normal && normal.itemSize !== 3) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${i} normal needs three components`);
            const uv = g.getAttribute("uv");
            if (uv && uv.itemSize !== 2) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${i} uv needs two components`);
            const index = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: count }, (_, k) => k);
            return { g, count, index, raster: rasterAttributes(g, count, i), positions: attributeFloats(position, 3), normals: normal ? attributeFloats(normal, 3) : null, uv };
        });
        const positions = concatFloats(parts.map((p) => p.positions));
        // The native upload accepts dense, optional streams. Fill only the missing parts in mixed batches, without editing callers.
        const normals = parts.some((p) => p.normals) ? concatFloats(parts.map((p) => {
            if (p.normals) return p.normals;
            const temp = new BufferGeometry().setAttribute("position", new BufferAttribute(p.positions, 3));
            temp.setIndex(new BufferAttribute(p.index, 1));
            temp.computeVertexNormals();
            const values = temp.getAttribute("normal")!.array as Float32Array;
            for (let i = 0; i < values.length; i += 3) {
                if (!values[i] && !values[i + 1] && !values[i + 2]) values[i + 1] = 1;
            }
            return values;
        })) : new Float32Array(0);
        const uvs = parts.some((p) => p.uv) ? concatFloats(parts.map((p) => p.uv ? attributeFloats(p.uv, 2) : new Float32Array(p.count * 2))) : new Float32Array(0);
        const indices = new Uint32Array(parts.reduce((n, p) => n + p.index.length, 0));
        let at = 0;
        for (const p of parts) { indices.set(p.index, at); at += p.index.length; }
        const result = native.vgBakeMeshStreams(
            path, positions, normals, uvs, indices, parts.map((p) => p.count), parts.map((p) => p.index.length), options.compress ?? true, options.threads ?? 0,
            parts.map((p) => p.raster.mask), concatFloats(parts.map((p) => p.raster.data)),
        );
        if (!result.cached) console.log(`virtual geometry: baked ${result.meshes} meshes, ${(result.triangles! / 1e6).toFixed(2)}M triangles, ${(result.bytes! / 1e6).toFixed(1)} MB in ${result.seconds!.toFixed(1)} s`);
        const geometry = new VirtualGeometry(result.path!);
        geometry.authored = parts.map((p) => ({
            positions: p.positions, indices: p.index,
            normals: p.normals,
            attributes: Object.fromEntries(Object.entries(p.g.attributes).filter(([name]) => name !== "position" && name !== "normal").map(([name, attribute]) => [name, attribute.clone()])),
        }));
        return geometry;
    }

    /**
     * Displacement baked into virtual geometry (Q9, ADR 0032): subdivides every geometry where its edges are longer than `displacement.maxEdge`, moves the
     * vertices along their normals by the height field ({@link displaceGeometry}) and bakes the result into clusters, so a flat wall with a few triangles becomes
     * millions of real triangles of relief that the cluster hierarchy streams and levels of detail as usual. Mesh `i` of the container is `items[i]`; `stats` of the
     * result lists what the subdivision made per item. The container name carries a hash of the final triangles, so a changed height bakes a new file.
     *
     * @example
     * const geo = VirtualGeometry.bakeDisplaced(".nova/vg/wall.nvg", [{ geometry: new PlaneGeometry(4, 3, 4, 3), displacement: { height: (u, v) => Math.sin(u * 60) * Math.sin(v * 45) * 0.5 + 0.5, scale: 0.06, maxEdge: 0.02 } }]);
     * scene.add(new VirtualMesh(geo, 0, new MeshStandardMaterial()));
     */
    static bakeDisplaced(path: string, items: readonly { geometry: BufferGeometry; displacement: DisplaceOptions }[], options: { compress?: boolean; threads?: number } = {}): VirtualGeometry & { displaceStats: DisplaceStats[] } {
        if (items.length === 0) throw new NovaError("NV-ASSET-0001", "VirtualGeometry.bakeDisplaced needs at least one geometry");
        const displaced = items.map((item) => displaceGeometry(item.geometry, item.displacement));
        const geometry = VirtualGeometry.bakeMeshes(path, displaced, options) as VirtualGeometry & { displaceStats: DisplaceStats[] };
        geometry.displaceStats = displaced.map((d) => d.displaceStats);
        return geometry;
    }

    /** @internal Pages requested and not yet in the pool. */
    get pending(): number { return native.vgPending(this.id); }

    /** @internal Starts loading `pages[i]` into slot `slots[i]` of the pool buffer. */
    loadPages(pool: GpuBuffer, pages: readonly number[], slots: readonly number[], ordered = false): void {
        const load = ordered ? native.vgLoadOrdered : native.vgLoadPages;
        load(this.id, pool.id, pages as number[], slots as number[]);
    }

    /** @internal Finishes loads that landed (at most `max`); returns the page and slot of each. */
    poll(max: number): ReturnType<typeof native.vgPoll> { return native.vgPoll(this.id, max); }

    /** @internal Per-page completion records, including read errors. Consumes the same queue as poll. */
    pollResults(max: number): ReturnType<typeof native.vgPollResults> { return native.vgPollResults(this.id, max); }

    /** @internal Chooses the page loader for `pool` ("auto", "directstorage" or "cpu"); returns the one in use. */
    setBackend(backend: "auto" | "directstorage" | "cpu", pool: GpuBuffer): string { return native.vgSetBackend(this.id, backend, pool.id); }

    /** @internal Raw table of the container: "clusters" (64 bytes each), "children" (uint32), "pages" (24 bytes each). */
    table(name: "clusters" | "children" | "pages"): ArrayBuffer {
        return native.vgTable(this.id, name);
    }

    /**
     * Measures how fast pages reach a buffer: loads `count` pages (round robin over the container) into the first `slots` page slots of `pool` with
     * "directstorage" (read + GDeflate decompression by the DirectStorage runtime straight into the buffer) or "cpu" (read + decompress on 4 threads,
     * no GPU upload) and waits for them. `gbPerSecond` is the effective throughput: decompressed bytes per second.
     */
    benchmarkLoad(pool: GpuBuffer, count: number, slots: number, backend: "directstorage" | "cpu"): VgBenchResult {
        return native.vgBenchLoad(this.id, pool.id, count, slots, backend);
    }

    dispose(): void {
        if (!this.open) return;
        this.open = false;
        native.vgClose(this.id);
    }
}

/**
 * Instances of one mesh of a {@link VirtualGeometry}. With `count` > 1 every instance has its own matrix (`setMatrixAt`) relative to this object.
 * The raster path draws the full cluster hierarchy. Ray tracing (hybrid and path tracing modes) sees a coarser stand-in, {@link rayProxy}, for
 * meshes with sources. Transparent, custom forward and raster-refraction draws use the full source without a cluster pass.
 * Sun shadow maps for explicit castShadow use the full source, too. A raster-only file cannot supply these draws.
 */
export class VirtualMesh extends Object3D {
    readonly isVirtualMesh = true;
    geometry: VirtualGeometry;
    meshIndex: number;
    material: Material;
    /** How many instances are drawn (<= the constructor's count). */
    count: number;
    /** Column-major matrices, 16 floats per instance; changed through `setMatrixAt`. */
    readonly instanceMatrix: Float32Array;
    /** Incremented by `setMatrixAt`. */
    instanceVersion = 1;

    constructor(geometry: VirtualGeometry, meshIndex: number, material: Material = new MeshStandardMaterial(), count = 1) {
        super();
        this.type = "VirtualMesh";
        this.geometry = geometry;
        this.meshIndex = meshIndex;
        this.syncSource();
        this.material = material;
        this.count = count;
        this.instanceMatrix = new Float32Array(count * 16);
        const identity = new Matrix4();
        for (let i = 0; i < count; i++) this.instanceMatrix.set(identity.elements, i * 16);
    }

    setMatrixAt(index: number, matrix: Matrix4): void {
        this.instanceMatrix.set(matrix.elements, index * 16);
        this.instanceVersion++;
    }
    getMatrixAt(index: number, target = new Matrix4()): Matrix4 { return target.fromArray(this.instanceMatrix, index * 16); }

    private proxy: InstancedMesh | null = null;
    private proxySynced = 0;
    private proxyTarget = 0;
    private cachedContainer: VirtualGeometry | null = null;
    private cachedMeshIndex = -1;

    /**
     * Triangles of the ray tracing stand-ins, finest last (see {@link rayProxies}): the level used for an instance depends on how large it appears
     * (bounding sphere radius over distance, `rayLodAngles`, one limit between each two levels). A level never has more triangles than the container's mesh.
     */
    rayLodTriangles: number[] = [2048, 16384, 131072];
    /** Apparent size (world radius / camera distance, dimensionless). One non-negative ordered limit per adjacent pair. Default 0.02 and 0.09. */
    rayLodAngles: number[] = [0.02, 0.09];
    private levels: Array<{ triangles: number; mesh: InstancedMesh | null; signature: string; synced: number }> = [];
    private levelOf = new Uint32Array(0);
    private lodConfig = "";
    private levelMap: number[] = [];
    private lodKey = "";
    private referenceInstances: InstancedMesh | null = null;
    private referenceSynced = 0;

    private syncSource(): void {
        if (this.cachedContainer === this.geometry && this.cachedMeshIndex === this.meshIndex) return;
        if (!Number.isInteger(this.meshIndex) || this.meshIndex < 0 || this.meshIndex >= this.geometry.meshCount) {
            throw new NovaError("NV-RENDER-0003", `VirtualMesh: mesh index ${this.meshIndex} is outside the container (${this.geometry.meshCount} meshes)`);
        }
        this.cachedContainer = this.geometry;
        this.cachedMeshIndex = this.meshIndex;
        this.proxy = this.referenceInstances = null;
        this.proxySynced = this.referenceSynced = 0;
        this.levels = [];
        this.lodConfig = this.lodKey = "";
        this.levelOf = new Uint32Array(0);
    }

    private rayTarget(requested: number): number {
        if (!Number.isSafeInteger(requested) || requested < 1) {
            throw new NovaError("NV-RENDER-0003", `VirtualMesh: ray triangle target must be a positive integer, got ${requested}`);
        }
        const full = this.geometry.sources[this.meshIndex]?.triangles ?? (this.geometry.authored[this.meshIndex]?.indices.length ?? 0) / 3;
        return Math.min(requested, full);
    }

    /** The geometry of a stand-in with about `maxTriangles` triangles (all of them when null: the real mesh); null when the container's source is unknown. */
    private standIn(maxTriangles: number | null): BufferGeometry | null {
        const source = this.geometry.sources[this.meshIndex];
        const authored = this.geometry.authored[this.meshIndex];
        if (!source && !authored) return null;
        const geometry = new BufferGeometry();
        if (!source && authored) {
            const attributes: Record<string, BufferAttribute> = {
                ...authored.attributes,
                position: new BufferAttribute(authored.positions, 3),
            };
            if (authored.normals) attributes.normal = new BufferAttribute(authored.normals, 3);
            if (maxTriangles === null || maxTriangles * 3 >= authored.indices.length) {
                for (const [name, attribute] of Object.entries(attributes)) geometry.setAttribute(name, new BufferAttribute(attribute.array, attribute.itemSize, attribute.normalized));
                geometry.setIndex(new BufferAttribute(authored.indices, 1));
            } else {
                const remap = native.vgRayRemap(authored.positions, authored.indices, maxTriangles);
                const vertices = new Uint32Array(remap.sourceVertices!);
                const indices = new Uint32Array(remap.indices!);
                if (vertices.length === 0 || indices.length === 0) {
                    throw new NovaError("NV-RENDER-0003", `VirtualMesh: simplifying mesh ${this.meshIndex} to ${maxTriangles} triangles produced an empty ray proxy. Request a larger target or use the full source.`);
                }
                geometry.setIndex(new BufferAttribute(indices, 1));
                for (const [name, attribute] of Object.entries(attributes)) {
                    const values = new (attribute.array.constructor as new (length: number) => TypedArray)(vertices.length * attribute.itemSize);
                    for (let i = 0; i < vertices.length; i++) {
                        const start = vertices[i]! * attribute.itemSize;
                        values.set(attribute.array.subarray(start, start + attribute.itemSize), i * attribute.itemSize);
                    }
                    geometry.setAttribute(name, new BufferAttribute(values, attribute.itemSize, attribute.normalized));
                }
            }
            if (!geometry.hasAttribute("normal")) geometry.computeVertexNormals();
            return geometry;
        }
        const triangles = maxTriangles === null ? source!.triangles : Math.min(source!.triangles, maxTriangles);
        const generated = native.vgRaySource(source!.kind, source!.seed, triangles);
        const positions = new Float32Array(generated.positions!);
        const indices = new Uint32Array(generated.indices!);
        geometry.setAttribute("position", new BufferAttribute(positions, 3));
        geometry.setIndex(new BufferAttribute(indices, 1));
        if (generated.uvs!.byteLength) geometry.setAttribute("uv", new BufferAttribute(new Float32Array(generated.uvs!), 2));
        const normals = generated.normals!;
        if (normals.byteLength === positions.byteLength) geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
        else geometry.computeVertexNormals();
        return geometry;
    }

    /**
     * The mesh the ray tracer traces for this one (hybrid and path tracing modes): a coarse version of the same shape (about `maxTriangles`
     * triangles, built from the procedural source the container was baked from), instanced like this object, never rasterized. Null when the
     * container was opened from a file (the source is unknown). One level for every instance; the renderer uses {@link rayProxies} instead.
     * Changing the positive integer target takes effect on the next call. Empty simplification results raise NV-RENDER-0003.
     */
    rayProxy(maxTriangles = 8192): InstancedMesh | null {
        this.syncSource();
        const target = this.rayTarget(maxTriangles);
        if (!this.proxy || this.proxyTarget !== target) {
            const geometry = this.standIn(target);
            if (!geometry) return null;
            const proxy = new InstancedMesh(geometry, this.material, this.count);
            proxy.rayOnly = true;
            proxy.rayProxy = true;
            proxy.instanceMatrix = this.instanceMatrix;
            this.proxy = proxy;
            this.proxyTarget = target;
            this.proxySynced = this.instanceVersion;
        }
        const proxy = this.proxy;
        this.syncStandIn(proxy);
        if (this.proxySynced !== this.instanceVersion) { proxy.instanceMatrixNeedsUpdate = true; this.proxySynced = this.instanceVersion; }
        return proxy;
    }

    private syncStandIn(proxy: InstancedMesh): void {
        proxy.material = this.material;
        proxy.count = this.count;
        proxy.castShadow = this.castShadow;
        proxy.receiveShadow = this.receiveShadow;
        proxy.receiveLocalShadow = this.receiveLocalShadow;
        proxy.matrixWorld.copy(this.matrixWorld);
        proxy.worldVersion = this.worldVersion;
        // Opaque stand-ins: rays do not hit their back faces (a ray that starts on the drawn surface below the stand-in's surface would shadow it with the stand-in).
        proxy.rayCullBack = !(this.material as { transmission?: number }).transmission && !this.material.transparent && this.material.side !== DoubleSide && !(this.material.alphaTest > 0);
    }

    /**
     * The stand-ins the ray tracer traces for this object from a camera at (`x`, `y`, `z`): every instance is drawn with one of the levels of detail
     * `rayLodTriangles` (meshes of 2048, 16384 and 131072 triangles by default), chosen by its apparent size so the nearby ones keep a precise silhouette
     * and normals in mirrors and the far ones stay cheap (the traced triangle count follows the screen, not the container). The result holds one instanced
     * mesh per level in use (never rasterized); empty when the container's source is unknown. The renderer calls this each frame; levels are built on first use.
     * Target and angle edits, including in-place changes, take effect on the next call. Use positive integer targets and one finite, ordered,
     * non-negative threshold between adjacent levels. Invalid requests or empty simplifications raise NV-RENDER-0003 without lowering quality.
     */
    rayProxies(x: number, y: number, z: number): InstancedMesh[] {
        this.syncSource();
        if (!this.geometry.sources[this.meshIndex] && !this.geometry.authored[this.meshIndex]) return [];
        const full = this.geometry.sources[this.meshIndex]?.triangles ?? (this.geometry.authored[this.meshIndex]!.indices.length / 3);
        const original = this.rayLodTriangles.length;
        if (original === 0) throw new NovaError("NV-RENDER-0003", "VirtualMesh: rayLodTriangles needs at least one positive triangle target");
        const targets = Array.from(this.rayLodTriangles, (t) => this.rayTarget(t));
        const limits = this.rayLodAngles;
        for (let i = 0; i < original - 1; i++) {
            const value = limits[i]!;
            if (!Number.isFinite(value) || value < 0 || (i > 0 && value < limits[i - 1]!)) {
                throw new NovaError("NV-RENDER-0003", `VirtualMesh: rayLodAngles[${i}] must be a finite, non-negative, ordered threshold`);
            }
        }
        const config = `${targets.join(",")}:${limits.slice(0, original - 1).join(",")}`;
        if (config !== this.lodConfig) {
            const sizes = [...new Set(targets)].sort((a, b) => a - b);
            this.levels = sizes.map((triangles) => this.levels.find((l) => l.triangles === triangles) ?? { triangles, mesh: null, signature: "", synced: 0 });
            this.levelMap = targets.map((t) => sizes.indexOf(t));
            this.lodConfig = config;
            this.levelOf.fill(0);
            this.lodKey = "";
        }
        const levels = this.levels, levelMap = this.levelMap;
        const m = this.matrixWorld.elements, inst = this.instanceMatrix;
        const sphere = this.geometry.meshes[this.meshIndex]!;
        const c = sphere.center;
        if (this.levelOf.length < this.count) { const grown = new Uint32Array(this.count); grown.set(this.levelOf); this.levelOf = grown; }
        const key = `${this.instanceVersion}:${this.worldVersion}:${this.count}:${x},${y},${z}`;
        if (key !== this.lodKey) {
            this.lodKey = key;
            for (let i = 0; i < this.count; i++) {
                const o = i * 16;
                // World matrix of the instance = matrixWorld * instanceMatrix (column-major): centre and largest axis scale.
                const w = (r: number, k: number): number => m[r]! * inst[o + k]! + m[r + 4]! * inst[o + k + 1]! + m[r + 8]! * inst[o + k + 2]!;
                const sx = Math.hypot(w(0, 0), w(1, 0), w(2, 0)), sy = Math.hypot(w(0, 4), w(1, 4), w(2, 4)), sz = Math.hypot(w(0, 8), w(1, 8), w(2, 8));
                const lx = inst[o]! * c[0]! + inst[o + 4]! * c[1]! + inst[o + 8]! * c[2]! + inst[o + 12]!;
                const ly = inst[o + 1]! * c[0]! + inst[o + 5]! * c[1]! + inst[o + 9]! * c[2]! + inst[o + 13]!;
                const lz = inst[o + 2]! * c[0]! + inst[o + 6]! * c[1]! + inst[o + 10]! * c[2]! + inst[o + 14]!;
                const wx = m[0]! * lx + m[4]! * ly + m[8]! * lz + m[12]!, wy = m[1]! * lx + m[5]! * ly + m[9]! * lz + m[13]!, wz = m[2]! * lx + m[6]! * ly + m[10]! * lz + m[14]!;
                const d = Math.max(Math.hypot(wx - x, wy - y, wz - z), 1e-3);
                const angle = (sphere.radius * Math.max(sx, sy, sz)) / d;
                // The level of the apparent size, with a 15% hysteresis around each limit so an instance at a limit does not flip between frames.
                let want = Math.min(this.levelOf[i]!, original - 1);
                while (want < original - 1 && angle > limits[want]! * 1.15) want++;
                while (want > 0 && angle < limits[want - 1]! * 0.85) want--;
                this.levelOf[i] = want;
            }
        }
        const out: InstancedMesh[] = [];
        for (let l = 0; l < levels.length; l++) {
            const level = levels[l]!;
            const members: number[] = [];
            for (let i = 0; i < this.count; i++) if (levelMap[this.levelOf[i]!] === l) members.push(i);
            if (members.length === 0) continue;
            if (!level.mesh) {
                const geometry = this.standIn(level.triangles >= full ? null : level.triangles);
                if (!geometry) return [];
                level.mesh = new InstancedMesh(geometry, this.material, this.count);
                level.mesh.rayOnly = true;
                level.mesh.rayProxy = true;
            }
            const mesh = level.mesh;
            this.syncStandIn(mesh);
            const signature = members.length === this.count ? `all:${this.count}` : members.join(",");
            if (signature !== level.signature || level.synced !== this.instanceVersion) {
                if (mesh.instanceMatrix.length < this.count * 16) mesh.instanceMatrix = new Float32Array(this.count * 16);
                for (let k = 0; k < members.length; k++) mesh.instanceMatrix.set(inst.subarray(members[k]! * 16, members[k]! * 16 + 16), k * 16);
                level.signature = signature;
                level.synced = this.instanceVersion;
                mesh.instanceMatrixNeedsUpdate = true;
            }
            mesh.count = members.length;
            out.push(mesh);
        }
        return out;
    }

    /**
     * The mesh the reference path tracer traces: the real triangles of the container's source (not a stand-in), all instances. Null when the source is unknown.
     * Also supplies indexed forward and shadow draws. Full geometry can be expensive; the returned object remains rayOnly.
     */
    referenceMesh(): InstancedMesh | null {
        this.syncSource();
        if (!this.referenceInstances) {
            const geometry = this.standIn(null);
            if (!geometry) return null;
            const mesh = new InstancedMesh(geometry, this.material, this.count);
            mesh.rayOnly = true;
            mesh.instanceMatrix = this.instanceMatrix;
            this.referenceInstances = mesh;
        }
        const mesh = this.referenceInstances;
        this.syncStandIn(mesh);
        mesh.rayCullBack = false;   // the reference traces the real triangles of the real mesh, two sided like everything else
        if (this.referenceSynced !== this.instanceVersion) { mesh.instanceMatrixNeedsUpdate = true; this.referenceSynced = this.instanceVersion; }
        return mesh;
    }

    /** Bounding sphere of the mesh in its own space. */
    get boundingSphere(): Sphere {
        const m = this.geometry.meshes[this.meshIndex]!;
        return new Sphere(new Vector3(m.center[0], m.center[1], m.center[2]), m.radius);
    }
}
