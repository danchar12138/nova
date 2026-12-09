// Virtual textures in the scene (Q9, ADR 0032): a container of BC7 page pyramids (`VirtualTextureSet`) and the textures it holds (`VirtualTexture`),
// which go into material slots like any other `Texture`. The renderer streams the pages the screen needs (lib/nova/render/vtex.ts).
import { native } from "nova-native";
import { NovaError } from "../errors";
import type { GpuTexture } from "../gpu";
import { Texture } from "./texture";

/**
 * Produces the pages of a runtime generated virtual texture (the terrain colour, see `Terrain.virtualTexture`) instead of reading them from a baked container:
 * the renderer asks for a page when the screen needs it and the generator draws it into the pool tile (a compute dispatch, finished within the frame).
 *
 * @example
 * const generator: VirtualTextureGenerator = {
 *     generate: (level, x, y, pool, tileX, tileY) => myPipeline.dispatchThreads({ pool: pool.uav, tile: [tileX, tileY], level, page: [x, y] }, [144, 144]),
 *     tail: () => new Uint8Array(21844).fill(128),
 * };
 * const texture = new VirtualTexture(null, 0, 16384, 16384, 1, 8, generator);   // 8 paged levels: 16384 down to 128 texels
 */
export interface VirtualTextureGenerator {
    /** Draws page (x, y) of mip `level` (128 x 128 texels plus the 8 texel border, 144 x 144 in all, texel (0, 0) is 8 texels left of and above the page) into the RGBA8 pool at texel (tileX, tileY). */
    generate(level: number, x: number, y: number, pool: GpuTexture, tileX: number, tileY: number): void;
    /** The always resident tail: a 64 x 64 RGBA8 image and its 6 smaller mips back to back (21844 bytes). */
    tail(): Uint8Array;
}

/** One procedural PBR material to bake (or a source image): see {@link VirtualTextureSet.bake}. */
export interface VirtualTextureSource {
    /** "stone" | "brick" | "wood" | "metal" | "moss" | "sand" | "tile" | "lava" | "snow" (procedural material: three textures colour, normal, ORM) or "image" (one texture from `file`). */
    kind: string;
    /** Image sources: project relative path of a PNG/JPG/TGA/BMP with power of two sides from 128 to 32768 texels. */
    file?: string;
    /** Image sources: "color" (sRGB), "data" (linear) or "normal" (tangent space normal map). Default "color". */
    usage?: "color" | "data" | "normal";
    /** Procedural: random seed. Default 1. */
    seed?: number;
    /** Procedural: texels per side (power of two, 128 to 32768). Default 4096. */
    width?: number;
    height?: number;
    /** The texture repeats (page borders wrap around). Default true. */
    wrap?: boolean;
}

/** The three maps of a procedural material of a set (see {@link VirtualTextureSet.material}). */
export interface VirtualMaterialMaps {
    map: VirtualTexture;
    normalMap: VirtualTexture;
    /** R occlusion, G roughness, B metalness: set it as `roughnessMap`, `metalnessMap` and `aoMap`. */
    ormMap: VirtualTexture;
}

/**
 * A texture whose pages are streamed in on demand: assign it to `material.map`, `normalMap`, `roughnessMap`/`metalnessMap`, `aoMap` or `emissiveMap` like any
 * other texture (virtual textures are opaque: use them on materials without alpha test or blending). Get them from a {@link VirtualTextureSet}.
 *
 * @example
 * const set = VirtualTextureSet.bake(".nova/vt/rock.nvt", [{ kind: "stone", seed: 3, width: 4096, height: 4096 }]);
 * const material = new MeshStandardMaterial({ map: set.texture(0) });   // 4096 x 4096 colour map that costs a few MB of video memory
 */
export class VirtualTexture extends Texture {
    readonly isVirtualTexture = true;
    /** The container this texture lives in (null for a runtime generated texture). */
    readonly set: VirtualTextureSet | null;
    /** The generator of a runtime generated texture (null for a texture of a container). */
    readonly generator: VirtualTextureGenerator | null;
    /** Index of the texture in the container. */
    readonly index: number;
    /** Format of the pages: "bc5" for normal maps (two channels, the shader rebuilds z), "bc7" for everything else. */
    readonly pageFormat: "bc7" | "bc5";
    /** Pages per side of level 0 (the finest level), x and y. */
    readonly pages: readonly [number, number];
    /** Mip levels that are streamed in pages (below them the always resident tail takes over). */
    readonly pagedLevels: number;
    /** @internal The id the renderer's system gave this texture object (-1 until a material that holds it is drawn). Clones get their own. */
    slotId = -1;

    constructor(set: VirtualTextureSet | null, index: number, width: number, height: number, flags: number, pagedLevels: number, generator: VirtualTextureGenerator | null = null) {
        super(null, width, height, "rgba8");
        this.set = set;
        this.generator = generator;
        this.index = index;
        this.pageFormat = (flags & 4) !== 0 ? "bc5" : "bc7";
        this.pages = [Math.ceil(width / 128), Math.ceil(height / 128)];
        this.pagedLevels = pagedLevels;
        this.colorSpace = (flags & 1) !== 0 ? "srgb" : "linear";
        this.wrapS = this.wrapT = (flags & 2) !== 0 ? "repeat" : "clamp";
        this.name = set ? `${set.path}#${index}` : `generated#${index}`;
    }

    /** A texture object over the same pages with its own transform and its own page table (so the renderer streams and budgets it as a separate texture). */
    override clone(): VirtualTexture {
        const t = new VirtualTexture(this.set, this.index, this.width, this.height, (this.colorSpace === "srgb" ? 1 : 0) | (this.wrapS === "repeat" ? 2 : 0) | (this.pageFormat === "bc5" ? 4 : 0), this.pagedLevels, this.generator);
        t.offset = [...this.offset]; t.rotation = this.rotation; t.repeat = [...this.repeat]; t.channel = this.channel;
        return t;
    }
}

/** @internal One opened handle on a container file: loads the pages of the textures that live in one pool (the BC7 pool or the BC5 pool). */
export class VtHandle {
    readonly id: number;

    constructor(readonly path: string, readonly format: "bc7" | "bc5", opened?: number) {
        this.id = opened ?? native.vtOpen(path).id!;
    }

    /** The always resident tail of texture `index` (64 x 64 with its 7 mip levels, 5488 bytes, BC7 or BC5). */
    tail(index: number): ArrayBuffer {
        return native.vtTail(this.id, index);
    }

    /** Picks how pages reach the pool texture (see `VirtualTextureSettings.backend`); returns the backend in use. */
    setBackend(backend: string, poolTexture: number): string {
        return native.vtSetBackend(this.id, backend, poolTexture);
    }

    /** Starts loading pages into pool tiles: five numbers per page (texture, level, page x, page y, tile). */
    loadPages(poolTexture: number, tilesPerRow: number, requests: readonly number[]): void {
        native.vtLoadPages(this.id, poolTexture, tilesPerRow, requests as number[]);
    }

    /** Page loads in flight. */
    get pending(): number {
        return native.vtPending(this.id);
    }

    /** Pool tiles whose data arrived (their upload is recorded into the frame through the staging texture). */
    poll(maxPages: number, stagingTexture: number): number[] {
        return native.vtPoll(this.id, maxPages, stagingTexture).map((p) => p.slot!);
    }

    close(): void {
        native.vtClose(this.id);
    }
}

/**
 * A container of virtual textures (a `.nvt` file under `.nova/`): BC7 pages of 128 x 128 texels with the whole mip pyramid, baked once and streamed by
 * the renderer within a fixed video memory pool (`renderer.virtualTextures.settings.poolMB`). Textures need power of two sides from 128 to 32768 texels.
 *
 * @example
 * const set = VirtualTextureSet.bake(".nova/vt/materials.nvt", [{ kind: "brick", seed: 1 }, { kind: "wood", seed: 2 }]);   // two 4096 x 4096 PBR materials
 * const brick = set.material(0);                                                                                              // { map, normalMap, ormMap }
 * const mat = new MeshStandardMaterial({ map: brick.map, normalMap: brick.normalMap, roughnessMap: brick.ormMap, metalnessMap: brick.ormMap, aoMap: brick.ormMap });
 */
export class VirtualTextureSet {
    readonly id: number;
    readonly path: string;
    readonly fileBytes: number;
    readonly textures: readonly VirtualTexture[];
    /** @internal Raw directory of the container (64 bytes per texture). */
    readonly directory: Uint8Array;
    private closed = false;
    private readonly handles = new Map<string, VtHandle>();

    private constructor(path: string) {
        const info = native.vtOpen(path);
        this.id = info.id!;
        this.handles.set("bc7", new VtHandle(path, "bc7", this.id));
        this.path = path;
        this.fileBytes = info.fileBytes!;
        this.directory = new Uint8Array(native.vtDirectory(this.id));
        const dv = new DataView(this.directory.buffer, this.directory.byteOffset, this.directory.byteLength);
        const list: VirtualTexture[] = [];
        for (let i = 0; i < info.textureCount!; i++) {
            const o = i * 64;
            list.push(new VirtualTexture(this, i, dv.getUint32(o, true), dv.getUint32(o + 4, true), dv.getUint32(o + 8, true), dv.getUint32(o + 12, true)));
        }
        this.textures = list;
    }

    /** Opens a container written earlier by {@link bake}. */
    static open(path: string): VirtualTextureSet {
        return new VirtualTextureSet(path);
    }

    /**
     * Bakes the sources into one container (multi-threaded BC7 encoding; a few seconds per 4096 x 4096 map; skipped when the container for these sources
     * exists) and opens it. Texture `i` of the set is source `i`, except that a procedural source makes three consecutive textures (see {@link material}).
     * `path` must be under `<project>/.nova/`; the real file name has a hash of the sources appended.
     *
     * @example
     * const set = VirtualTextureSet.bake(".nova/vt/ground.nvt", [{ kind: "sand", seed: 5, width: 2048, height: 2048 }, { kind: "image", file: "assets/mask.png", usage: "data" }]);
     */
    static bake(path: string, sources: readonly VirtualTextureSource[], options: { quality?: 0 | 1 | 2 } = {}): VirtualTextureSet {
        if (sources.length === 0) throw new NovaError("NV-ASSET-0001", "VirtualTextureSet.bake needs at least one source");
        const result = native.vtBake(
            path, sources.map((s) => s.kind), sources.map((s) => s.file ?? ""), sources.map((s) => s.usage ?? "color"), sources.map((s) => s.seed ?? 1),
            sources.map((s) => s.width ?? 4096), sources.map((s) => s.height ?? s.width ?? 4096), sources.map((s) => (s.wrap ?? true) ? 1 : 0), options.quality ?? 1,
        );
        if (!result.cached) console.log(`virtual textures: baked ${result.textures} textures, ${(result.bytes! / 1e6).toFixed(0)} MB in ${result.seconds!.toFixed(1)} s`);
        return new VirtualTextureSet(result.path!);
    }

    /** The three textures of procedural source `source` (texture indices 3 * source + 0..2); only valid when every source before it is procedural too. */
    material(source: number): VirtualMaterialMaps {
        const t = this.textures;
        const i = source * 3;
        if (i + 2 >= t.length) throw new NovaError("NV-ASSET-0001", `VirtualTextureSet.material(${source}): the set has ${t.length} textures`);
        return { map: t[i]!, normalMap: t[i + 1]!, ormMap: t[i + 2]! };
    }

    /** Texture `index` of the container. */
    texture(index: number): VirtualTexture {
        const t = this.textures[index];
        if (!t) throw new NovaError("NV-ASSET-0001", `VirtualTextureSet.texture(${index}): the set has ${this.textures.length} textures`);
        return t;
    }

    /** @internal The handle that loads the pages of the textures of `format` (opened on first use: the BC7 and the BC5 pool each stream from their own). */
    handle(format: "bc7" | "bc5"): VtHandle {
        let h = this.handles.get(format);
        if (!h) this.handles.set(format, (h = new VtHandle(this.path, format)));
        return h;
    }

    /** Releases the file. The textures must not be used afterwards. */
    dispose(): void {
        if (this.closed) return;
        this.closed = true;
        for (const h of this.handles.values()) h.close();
        this.handles.clear();
    }
}

/**
 * True for a {@link VirtualTexture}.
 *
 * @example
 * if (isVirtualTexture(material.map)) console.log("paged texture", material.map.pagedLevels, "levels");
 */
export function isVirtualTexture(t: Texture | null | undefined): t is VirtualTexture {
    return !!t && (t as VirtualTexture).isVirtualTexture === true;
}
