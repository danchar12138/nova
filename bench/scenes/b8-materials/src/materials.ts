// The B8 material table (PLAN 11.1): one sphere per OpenPBR layer. The same table is read by the CPU reference (tools/nova_tools/openpbr_ref.py): keep the
// parameters here plain numbers.
export interface B8Material {
    name: string;
    /** OpenPBRMaterial parameters (colors as 0xRRGGBB). */
    params: Record<string, number>;
    /** Sun on (the sky of radiance 1 is always there). */
    sun: boolean;
}

export const B8: B8Material[] = [
    { name: "diffuse", params: { baseColor: 0xc89a6a, specularWeight: 0, specularRoughness: 1 }, sun: true },
    { name: "dielectric", params: { baseColor: 0x4a6aaa, specularRoughness: 0.35, specularIor: 1.5 }, sun: true },
    { name: "metal", params: { baseColor: 0xffc85a, baseMetalness: 1, specularRoughness: 0.35 }, sun: true },
    { name: "anisotropy", params: { baseColor: 0xd8d8d8, baseMetalness: 1, specularRoughness: 0.45, specularRoughnessAnisotropy: 0.8 }, sun: true },
    { name: "coat", params: { baseColor: 0xb02020, specularRoughness: 0.5, coatWeight: 1, coatRoughness: 0.3, coatIor: 1.6 }, sun: true },
    { name: "fuzz", params: { baseColor: 0x40206a, specularRoughness: 0.9, specularWeight: 0.3, fuzzWeight: 1, fuzzColor: 0xe0c0ff, fuzzRoughness: 0.5 }, sun: true },
    { name: "thinfilm", params: { baseColor: 0x202020, specularRoughness: 0.3, thinFilmWeight: 1, thinFilmThickness: 520, thinFilmIor: 1.45 }, sun: true },
    { name: "transmission", params: { baseColor: 0xffffff, specularRoughness: 0.02, transmissionWeight: 1, transmissionColor: 0x80c0ff, transmissionDepth: 1.2, transmissionThickness: 1.2 }, sun: false },
    { name: "subsurface", params: { baseColor: 0xe8b8a0, specularRoughness: 0.5, subsurfaceWeight: 1, subsurfaceColor: 0xe07050, subsurfaceRadius: 0.006 }, sun: true },
];
