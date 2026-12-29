// Block-compressed textures: images of at least 256 x 256 texels are cooked to BC7 (BC5 / BC4 on request) with their whole mip chain, by
// TextureLoader, GLTFLoader and compressTexture; `compress = false` keeps rgba8.
import { time, reloadAsset, DataTexture, GLTFLoader, MaterialXLoader, Mesh, MeshStandardMaterial, TextureLoader, compressTexture, fs } from "nova";
import { describe, expect, it } from "nova/test";

const DIR = ".nova/test/bc";

/** A 24-bit BMP with a smooth gradient plus some structure, `size` x `size`. */
function bmp(size: number): Uint8Array {
    const row = Math.ceil((size * 3) / 4) * 4;
    const out = new Uint8Array(54 + row * size);
    const v = new DataView(out.buffer);
    out[0] = 0x42; out[1] = 0x4d;
    v.setUint32(2, out.length, true); v.setUint32(10, 54, true); v.setUint32(14, 40, true);
    v.setInt32(18, size, true); v.setInt32(22, size, true); v.setUint16(26, 1, true); v.setUint16(28, 24, true);
    v.setUint32(34, row * size, true);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const stripe = (x + y) % 37 < 12 ? 40 : 0;
            out.set([(y * 255) / size + 20, (x * 255) / size, 90 + stripe], 54 + y * row + x * 3);
        }
    }
    return out;
}

// 4x4 blocks of 16 (bc7, bc5) or 8 (bc4) bytes per level; the chain of a 256 x 256 image has 9 levels.
function chainBytes(size: number, blockBytes: number): number {
    let total = 0;
    for (let s = size; ; s = Math.max(1, s >> 1)) {
        total += Math.ceil(s / 4) ** 2 * blockBytes;
        if (s === 1) break;
    }
    return total;
}

describe("MaterialX", () => {
    const parse = (xml: string) => new MaterialXLoader().parse(`<materialx>${xml}</materialx>`);
    const surface = (body: string) => `<open_pbr_surface name="a">${body}</open_pbr_surface>`;
    it("preserves constants through node graphs and never adds emission to an empty surface", () => {
        const doc = parse(`<nodegraph name="g"><multiply name="scale"><input name="in1" value="2"/><input name="in2" value="0.2,0.3,0.4"/></multiply>
            <output name="rgb" nodename="scale"/></nodegraph>${surface('<input name="base_color" nodegraph="g" output="rgb"/>')}
            <surfacematerial name="mapped"><input name="surfaceshader" nodename="a"/></surfacematerial>`);
        const m = doc.materials.get("mapped")!;
        expect([m.baseColor.r, m.baseColor.g, m.baseColor.b]).toEqual([0.4, 0.6, 0.8]);
        expect(doc.warnings).toEqual([]);
        const usd = parse('<UsdPreviewSurface name="a"/>');
        expect(usd.materials.get("a")!.emissionLuminance).toBe(0);
        expect(usd.warnings.length).toBe(1);
    });
    it("rejects broken connections, cycles and unsupported inputs without substituting an unrelated shader", () => {
        expect(() => parse(surface('<input name="base_color" nodename="lost"/>'))).toThrow("lost");
        expect(() => parse(surface('<input name="base_weight" value="NaN"/>'))).toThrow("NaN");
        expect(() => parse(surface('<input name="coat_color" value="0,1,0"/>'))).toThrow("coat_color");
        expect(() => parse(surface('<input name="specular_weight" value="1,2"/>'))).toThrow("specular_weight");
        expect(() => parse(surface("") + '<surfacematerial name="x"><input name="surfaceshader" nodename="missing"/></surfacematerial>')).toThrow("missing");
        expect(() => parse('<multiply name="loop"><input name="in1" nodename="loop"/></multiply>' + surface('<input name="base_color" nodename="loop"/>'))).toThrow("cyclic");
        expect(() => parse('<open_pbr_surface name="a"></image>')).toThrow("mismatched");
    });
});

describe("block-compressed textures", () => {
    it("TextureLoader cooks a large image to BC7 with its mip chain, and compress = false keeps rgba8", () => {
        fs.writeFile(`${DIR}/big.bmp`, bmp(256));
        fs.writeFile(`${DIR}/small.bmp`, bmp(64));
        const color = new TextureLoader().load(`${DIR}/big.bmp`);
        expect(color.format).toBe("bc7");
        expect(color.colorSpace).toBe("srgb");
        expect(color.mipLevels).toBe(9);
        expect(color.data!.byteLength).toBe(chainBytes(256, 16));
        expect(color.width).toBe(256);

        const loader = new TextureLoader();
        loader.compress = false;
        const raw = loader.load(`${DIR}/big.bmp`);
        expect(raw.format).toBe("rgba8");
        expect(raw.mipLevels).toBe(1);

        expect(new TextureLoader().load(`${DIR}/small.bmp`).format).toBe("rgba8");   // below the 256 x 256 policy

        const normal = new TextureLoader();
        normal.srgb = false;
        normal.compress = "bc5";
        const n = normal.load(`${DIR}/big.bmp`);
        expect(n.format).toBe("bc5");
        expect(n.colorSpace).toBe("linear");
        expect(n.data!.byteLength).toBe(chainBytes(256, 16));

        const mask = new TextureLoader();
        mask.compress = "bc4";
        expect(mask.load(`${DIR}/big.bmp`).data!.byteLength).toBe(chainBytes(256, 8));

        // the cook is cached by content hash: the second load returns the same bytes
        const again = new TextureLoader().load(`${DIR}/big.bmp`);
        expect(Array.from(again.data as Uint8Array).slice(0, 64)).toEqual(Array.from(color.data as Uint8Array).slice(0, 64));
    });

    it("compressTexture turns a DataTexture into BC7 in place, and leaves small or unaligned ones alone", () => {
        const pixels = new Uint8Array(256 * 256 * 4);
        for (let i = 0; i < pixels.length; i += 4) pixels.set([i % 251, (i >> 8) % 241, 120, 255], i);
        const t = new DataTexture(pixels, 256, 256);
        t.colorSpace = "srgb";
        expect(compressTexture(t)).toBe(t);
        expect(t.format).toBe("bc7");
        expect(t.mipLevels).toBe(9);
        expect(t.data!.byteLength).toBe(chainBytes(256, 16));

        const small = compressTexture(new DataTexture(new Uint8Array(64 * 64 * 4), 64, 64));
        expect(small.format).toBe("rgba8");
        const odd = compressTexture(new DataTexture(new Uint8Array(258 * 256 * 4), 258, 256));
        expect(odd.format).toBe("rgba8");
        const forced = compressTexture(new DataTexture(new Uint8Array(64 * 64 * 4), 64, 64), { format: "bc7" });
        expect(forced.format).toBe("bc7");
        const normals = new DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
        normals.mipContent = "normal";
        expect(compressTexture(normals).format).toBe("bc5");
        const tiny = new DataTexture(new Uint8Array(2 * 2 * 4), 2, 2);
        compressTexture(tiny, { format: "bc5" });
        expect(tiny.format).toBe("rgba8");
        expect(tiny.mipContent).toBe("normal");
        tiny.colorSpace = "srgb";
        expect(() => compressTexture(tiny)).toThrow("NV-ASSET-0001");
        const truncated = new DataTexture(new Uint8Array(24).subarray(4, 16), 2, 2);
        expect(() => compressTexture(truncated, { format: "bc5" })).toThrow("NV-ASSET-0001");
        expect(truncated.mipContent).toBe("channels");
    });

    it("GLTFLoader filters normal mips independently of the color compression policy", async () => {
        fs.writeFile(`${DIR}/m/tex.bmp`, bmp(256));
        const normals = bmp(2);
        for (const offset of [54, 62]) normals.set([128, 128, 255, 128, 255, 128], offset);
        fs.writeFile(`${DIR}/m/normals.bmp`, normals);
        fs.writeFile(`${DIR}/m/tri.bin`, new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer));
        fs.writeFile(`${DIR}/m/tri.gltf`, new TextEncoder().encode(JSON.stringify({
            asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
            meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
            materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 1 } }],
            textures: [{ source: 0 }, { source: 1 }], images: [{ uri: "tex.bmp" }, { uri: "normals.bmp" }],
            accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
            bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ uri: "tri.bin", byteLength: 36 }],
        })));
        const mapOf = (gltf: { scene: { traverse(f: (o: object) => void): void } }) => {
            let map: { format: string; mipLevels: number } | null = null;
            gltf.scene.traverse((o) => {
                if (!(o instanceof Mesh)) return;
                const material = o.material as MeshStandardMaterial;
                map = material.map as typeof map;
                const normal = material.normalMap!;
                expect(normal.format).toBe("rgba8");
                expect(normal.mipLevels).toBe(2);
                expect(Array.from((normal.data as Uint8Array).slice(-4))).toEqual([218, 218, 128, 255]);
            });
            return map as { format: string; mipLevels: number } | null;
        };
        const fallback = new TextureLoader();
        fallback.compress = "bc5";
        const tiny = fallback.load(`${DIR}/m/normals.bmp`);
        expect(tiny.format).toBe("rgba8");
        expect(tiny.colorSpace).toBe("linear");
        expect(tiny.mipContent).toBe("normal");
        const on = mapOf(await new GLTFLoader().loadAsync(`${DIR}/m/tri.gltf`));
        expect(on?.format).toBe("bc7");
        expect(on?.mipLevels).toBe(9);
        const loader = new GLTFLoader();
        loader.compress = false;
        expect(mapOf(await loader.loadAsync(`${DIR}/m/tri.gltf`))?.format).toBe("rgba8");
    });
});

it("background assets > captures options, isolates failures and reuses the live texture on reload", async () => {
    const path=`${DIR}/queued.bmp`, loader=new TextureLoader();
    fs.writeFile(path,bmp(64));
    const frame=time.frame;
    loader.compress="bc5";
    const normal=loader.loadAsync(path);
    const failure=loader.loadAsync("../outside.bmp").then(()=>"unexpected", e=>e.code);
    loader.compress=false;
    const raw=loader.loadAsync(path);
    loader.compress="bc4";
    const [a,code,b]=await Promise.all([normal,failure,raw]);
    expect(time.frame).toBeGreaterThan(frame);
    expect(code).toBe("NV-ASSET-0002");
    expect([a.format,a.colorSpace,a.mipLevels,b.format,b.colorSpace,b.mipLevels]).toEqual(["bc5","linear",7,"rgba8","srgb",1]);
    loader.compress="bc5";
    expect(a.data).toEqual(loader.load(path).data);
    fs.writeFile(path,bmp(32));
    expect(reloadAsset(path).every(event=>event.ok)).toBe(true);
    expect([a.width,b.width,a.format,b.format]).toEqual([32,32,"bc5","rgba8"]);
});
