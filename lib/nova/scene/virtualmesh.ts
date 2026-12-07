// Virtualized geometry in the scene (PLAN 12.11 P8): a container of cluster DAGs (`VirtualGeometry`) and instances of its meshes (`VirtualMesh`).
import { native } from "nova-native";
import type { VgBenchResult } from "nova-native";
import type { GpuBuffer } from "../gpu";
import { NovaError } from "../errors";
import { Matrix4, Sphere, Vector3 } from "../math";
import { Material, MeshStandardMaterial } from "./material";
import { Object3D } from "./object3d";
import { BufferAttribute, BufferGeometry } from "./geometry";
import { InstancedMesh } from "./mesh";

function attributeFloats(attribute: BufferAttribute, items: number): Float32Array {
    const out = new Float32Array(attribute.count * items);
    for (let i = 0; i < attribute.count; i++) {
        out[i * items] = attribute.getX(i);
        out[i * items + 1] = attribute.getY(i);
        if (items > 2) out[i * items + 2] = attribute.getZ(i);
    }
    return out;
}

function concatFloats(parts: readonly Float32Array[]): Float32Array {
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

/** Description of a procedural mesh baked by {@link VirtualGeometry.bake}. */
export interface ProceduralMeshSource {
    /** "rock" (noisy sphere), "knot" (torus knot) or "terrain" (height field patch). */
    kind: "rock" | "knot" | "terrain";
    seed: number;
    /** Triangles of the finest level. */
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
    authored: readonly ({ positions: Float32Array; indices: Uint32Array; normals: Float32Array | null } | undefined)[] = [];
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

    /** Opens a container written earlier. */
    static open(path: string): VirtualGeometry {
        return new VirtualGeometry(path);
    }

    /**
     * Builds procedural meshes into a container (multi-threaded; skipped when `path` already holds a container with that many meshes) and opens it.
     * `path` must be under `<project>/.nova/`.
     */
    static bake(path: string, sources: readonly ProceduralMeshSource[], options: { compress?: boolean; threads?: number } = {}): VirtualGeometry {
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
     * the cluster hierarchy, the streaming and the culling of virtual geometry. Each geometry needs `position` (float3) and an index; `normal` and `uv`
     * are used when every geometry has them (normals are computed otherwise). Mesh `i` of the container is `geometries[i]`.
     * The file name gets a hash of the content, so editing a mesh bakes a new container (the old file stays; delete `.nova/vg` to clean up).
     * `path` must be under `<project>/.nova/`. The ray tracer gets a coarse copy of every mesh.
     *
     * @example
     * const geo = VirtualGeometry.bakeMeshes(".nova/vg/torus.nvg", [new TorusKnotGeometry(1, 0.3, 400, 64)]);
     * scene.add(new VirtualMesh(geo, 0, new MeshStandardMaterial()));
     */
    static bakeMeshes(path: string, geometries: readonly BufferGeometry[], options: { compress?: boolean; threads?: number } = {}): VirtualGeometry {
        if (geometries.length === 0) throw new NovaError("NV-ASSET-0001", "VirtualGeometry.bakeMeshes needs at least one geometry");
        const parts = geometries.map((g, i) => {
            const position = g.getAttribute("position");
            if (!position || position.itemSize !== 3) throw new NovaError("NV-ASSET-0001", `VirtualGeometry.bakeMeshes: geometry ${i} has no position attribute`);
            const count = position.count;
            const index = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: count }, (_, k) => k);
            return { g, count, index, positions: attributeFloats(position, 3) };
        });
        const withNormals = parts.every((p) => p.g.getAttribute("normal"));
        const withUvs = parts.every((p) => p.g.getAttribute("uv"));
        const positions = concatFloats(parts.map((p) => p.positions));
        const normals = withNormals ? concatFloats(parts.map((p) => attributeFloats(p.g.getAttribute("normal")!, 3))) : new Float32Array(0);
        const uvs = withUvs ? concatFloats(parts.map((p) => attributeFloats(p.g.getAttribute("uv")!, 2))) : new Float32Array(0);
        const indices = new Uint32Array(parts.reduce((n, p) => n + p.index.length, 0));
        let at = 0;
        for (const p of parts) { indices.set(p.index, at); at += p.index.length; }
        const result = native.vgBakeMeshes(
            path, positions, normals, uvs, indices, parts.map((p) => p.count), parts.map((p) => p.index.length), options.compress ?? true, options.threads ?? 0,
        );
        if (!result.cached) console.log(`virtual geometry: baked ${result.meshes} meshes, ${(result.triangles! / 1e6).toFixed(2)}M triangles, ${(result.bytes! / 1e6).toFixed(1)} MB in ${result.seconds!.toFixed(1)} s`);
        const geometry = new VirtualGeometry(result.path!);
        geometry.authored = parts.map((p, i) => ({
            positions: p.positions, indices: p.index,
            normals: withNormals ? attributeFloats(geometries[i]!.getAttribute("normal")!, 3) : null,
        }));
        return geometry;
    }

    /** @internal Pages requested and not yet in the pool. */
    get pending(): number { return native.vgPending(this.id); }

    /** @internal Starts loading `pages[i]` into slot `slots[i]` of the pool buffer. */
    loadPages(pool: GpuBuffer, pages: readonly number[], slots: readonly number[]): void {
        native.vgLoadPages(this.id, pool.id, pages as number[], slots as number[]);
    }

    /** @internal Finishes loads that landed (at most `max`); returns the page and slot of each. */
    poll(max: number): ReturnType<typeof native.vgPoll> { return native.vgPoll(this.id, max); }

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
 * meshes baked from procedural sources; shadow maps do not see virtual meshes.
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
        if (meshIndex < 0 || meshIndex >= geometry.meshCount) throw new NovaError("NV-RENDER-0003", `VirtualMesh: mesh index ${meshIndex} is outside the container (${geometry.meshCount} meshes)`);
        this.type = "VirtualMesh";
        this.geometry = geometry;
        this.meshIndex = meshIndex;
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

    /**
     * The mesh the ray tracer traces for this one (hybrid and path tracing modes): a coarse version of the same shape (about `maxTriangles`
     * triangles, built from the procedural source the container was baked from), instanced like this object, never rasterized. Null when the
     * container was opened from a file (the source is unknown). The renderer calls this each frame; it keeps the instances in step.
     */
    rayProxy(maxTriangles = 8192): InstancedMesh | null {
        const source = this.geometry.sources[this.meshIndex];
        const authored = this.geometry.authored[this.meshIndex];
        if (!source && !authored) return null;
        if (!this.proxy && !source && authored) {
            const part = (name: "positions" | "normals" | "indices") =>
                native.vgSimplifyMesh(authored.positions, authored.normals ?? new Float32Array(0), authored.indices, maxTriangles, name).slice(0);
            const geometry = new BufferGeometry();
            geometry.setAttribute("position", new BufferAttribute(new Float32Array(part("positions")), 3));
            geometry.setIndex(new BufferAttribute(new Uint32Array(part("indices")), 1));
            const normals = part("normals");
            if (normals.byteLength > 0) geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
            else geometry.computeVertexNormals();
            const proxy = new InstancedMesh(geometry, this.material, this.count);
            proxy.rayOnly = true;
            proxy.instanceMatrix = this.instanceMatrix;
            this.proxy = proxy;
            this.proxySynced = this.instanceVersion;
        }
        if (!this.proxy && source) {
            const positions = new Float32Array(native.vgProxyMesh(source.kind, source.seed, Math.min(source.triangles, maxTriangles), "positions").slice(0));
            const indices = new Uint32Array(native.vgProxyMesh(source.kind, source.seed, Math.min(source.triangles, maxTriangles), "indices").slice(0));
            const geometry = new BufferGeometry();
            geometry.setAttribute("position", new BufferAttribute(positions, 3));
            geometry.setIndex(new BufferAttribute(indices, 1));
            const normals = native.vgProxyMesh(source.kind, source.seed, Math.min(source.triangles, maxTriangles), "normals");
            if (normals.byteLength === positions.byteLength) geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals.slice(0)), 3));
            else geometry.computeVertexNormals();
            const proxy = new InstancedMesh(geometry, this.material, this.count);
            proxy.rayOnly = true;
            proxy.instanceMatrix = this.instanceMatrix;
            this.proxy = proxy;
            this.proxySynced = this.instanceVersion;
        }
        const proxy = this.proxy!;
        proxy.material = this.material;
        proxy.count = this.count;
        proxy.castShadow = this.castShadow;
        proxy.receiveShadow = this.receiveShadow;
        proxy.matrixWorld.copy(this.matrixWorld);
        proxy.worldVersion = this.worldVersion;
        if (this.proxySynced !== this.instanceVersion) { proxy.allUpdated = true; this.proxySynced = this.instanceVersion; }
        return proxy;
    }

    /** Bounding sphere of the mesh in its own space. */
    get boundingSphere(): Sphere {
        const m = this.geometry.meshes[this.meshIndex]!;
        return new Sphere(new Vector3(m.center[0], m.center[1], m.center[2]), m.radius);
    }
}
