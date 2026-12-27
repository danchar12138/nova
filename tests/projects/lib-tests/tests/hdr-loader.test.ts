import { HDRLoader, encodePng, reloadAsset } from "nova";
import { writeFile } from "nova/fs";
import { it, expect } from "nova/test";

it("HDR environment > keeps linear RGBE samples across a failed replacement and retries on the same handle", async () => {
    const path = ".nova/panorama.hdr";
    const header = new TextEncoder().encode("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n");
    const save = (exponent: number) => writeFile(path, new Uint8Array([...header,128,64,32,exponent,0,0,0,0]));
    save(130);
    const loader = new HDRLoader(), t = loader.load(path), version = t.version, data = t.data;
    expect([t.mapping,t.colorSpace,t.format,t.generateMipmaps]).toEqual(["equirectangular","linear","rgba32f",false]);
    expect([t.width,t.height]).toEqual([2,1]);
    const first = (t.data as Float32Array)[0];
    expect(first).toBeCloseTo(2,1);
    expect(Array.from(t.data as Float32Array).slice(3)).toEqual([1,0,0,0,1]);
    writeFile(path,encodePng({width:1,height:1,data:new Uint8Array(4)}));
    expect(() => loader.load(path)).toThrow("not an HDR image");
    expect(reloadAsset(path).map(e => e.ok)).toEqual([false]);
    expect(t.data === data && t.version === version && t.width === 2).toBe(true);
    save(131);
    expect(reloadAsset(path).map(e => e.ok)).toEqual([true]);
    expect((t.data as Float32Array)[0]).toBe(first*2);
    expect(t.version).toBe(version+1);
    expect((await loader.loadAsync(path)).data).toEqual(t.data);
});
