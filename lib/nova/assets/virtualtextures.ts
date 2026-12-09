// Resident (ordinary) textures of the procedural materials the virtual textures bake: the full resolution reference (Q9, ADR 0032).
import { native } from "nova-native";
import { DataTexture, type Texture } from "../scene/texture";
import { compressTexture } from "./textures";

/**
 * The same procedural material as `VirtualTextureSet.bake` makes, as ordinary resident textures (BC7 colour and ORM, BC5 normal, full mip chain):
 * the full resolution reference the virtual textures are compared with (video memory about 22 MB per 4096 x 4096 map). `compress: false` keeps the
 * pixels uncompressed (rgba8, no mip chain on the GPU side beyond what the renderer makes: 85 MB per 4096 x 4096 map).
 *
 * @example
 * const m = residentMaterial("stone", 3, 2048);   // same pixels as a virtual { kind: "stone", seed: 3, width: 2048 }
 * const mat = new MeshStandardMaterial({ map: m.map, normalMap: m.normalMap, roughnessMap: m.ormMap, metalnessMap: m.ormMap, aoMap: m.ormMap });
 */
export function residentMaterial(kind: string, seed: number, width = 4096, height = width, options: { compress?: boolean } = {}): { map: Texture; normalMap: Texture; ormMap: Texture } {
    const make = (part: "color" | "normal" | "orm"): Texture => {
        const t = new DataTexture(new Uint8Array(native.vtProceduralImage(kind, seed, width, height, part)), width, height);
        t.colorSpace = part === "color" ? "srgb" : "linear";
        t.name = `${kind}-${seed}-${part}`;
        return options.compress === false ? t : compressTexture(t, { format: part === "normal" ? "bc5" : "bc7" });
    };
    return { map: make("color"), normalMap: make("normal"), ormMap: make("orm") };
}
