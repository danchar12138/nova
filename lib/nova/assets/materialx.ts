// MaterialX import (PLAN 12.14, a subset): reads a .mtlx document and builds OpenPBRMaterial objects from its surface shaders.
//
//   const mx = new MaterialXLoader().load("assets/gold.mtlx");
//   mesh.material = mx.materials.get("gold")!;       // by the name of the <surfacematerial> (or of the shader when the file has no material)
//   console.log(mx.warnings);                         // inputs the importer did not understand
//
// Shaders: open_pbr_surface, standard_surface, gltf_pbr, UsdPreviewSurface. Inputs may be constants, `image` / `tiledimage` nodes (also inside a
// <nodegraph>), a `multiply` of an image and a constant, a `normalmap` node, a `constant` node. Roughness and metalness images are packed into the
// glTF-style metal-roughness texture. Every other node (noise, math graphs, ...) is skipped with a warning naming it: the engine does not generate
// Slang from node graphs (docs/decisions/0014-p11-materials-characters.md); write those as a SlangMaterial.
import { Color } from "../math";
import { OpenPBRMaterial } from "../scene/material";
import { Texture } from "../scene/texture";
import { readText } from "../fs";
import { TextureLoader } from "./textures";

interface XmlNode {
    tag: string;
    attrs: Record<string, string>;
    children: XmlNode[];
}

/** A small XML reader: elements, attributes, comments and the XML declaration are enough for MaterialX documents. */
function parseXml(text: string): XmlNode {
    const root: XmlNode = { tag: "#root", attrs: {}, children: [] };
    const stack: XmlNode[] = [root];
    const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
        if (m[1]) {
            if (stack.length > 1) stack.pop();
        } else if (m[2]) {
            const attrs: Record<string, string> = {};
            const attrRe = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
            let a: RegExpExecArray | null;
            while ((a = attrRe.exec(m[3] ?? ""))) attrs[a[1]!] = (a[2] ?? a[3] ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
            const node: XmlNode = { tag: m[2], attrs, children: [] };
            stack[stack.length - 1]!.children.push(node);
            if (m[4] !== "/") stack.push(node);
        }
    }
    return root.children.find((c) => c.tag === "materialx") ?? root;
}

/** What an input of a shader resolves to. */
interface Resolved {
    /** Constant value (number or the components of a color / vector). */
    value?: number[];
    texture?: { file: string; colorspace: string; tiling: [number, number]; offset: [number, number] };
    /** Multiplier applied to the texture (a `multiply` node's constant). */
    scale?: number[];
}

/** The result of `MaterialXLoader.load`. */
export interface MaterialXDocument {
    /** Materials by name: the <surfacematerial> elements, or the shaders when the file has no material. */
    materials: Map<string, OpenPBRMaterial>;
    /** Things the importer skipped or did not understand. */
    warnings: string[];
}

const SURFACE_SHADERS = new Set(["open_pbr_surface", "standard_surface", "gltf_pbr", "UsdPreviewSurface"]);

function numbers(text: string): number[] {
    return text.split(/[\s,]+/).filter((s) => s.length > 0).map(Number);
}

/** Directory part of a path. */
function dirname(path: string): string {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return i < 0 ? "" : path.slice(0, i + 1);
}

/** Imports MaterialX (.mtlx) documents into OpenPBRMaterial objects: `load(path)` reads a file, `parse(text, baseDir)` takes the XML text.
 * @example const document = new MaterialXLoader().load("assets/input.mtlx");
 */
export class MaterialXLoader {
    /** Reads and imports the file. */
    load(path: string): MaterialXDocument {
        return this.parse(readText(path), dirname(path));
    }

    /** Imports a document from its text; `baseDir` is what relative image paths are relative to. */
    parse(text: string, baseDir = ""): MaterialXDocument {
        const doc = parseXml(text);
        const warnings: string[] = [];
        const scopes = new Map<string, XmlNode>();   // node name -> node, for the document level and "graph/name" for the nodegraphs
        const graphs = new Map<string, XmlNode>();
        for (const c of doc.children) {
            if (c.tag === "nodegraph") {
                graphs.set(c.attrs.name ?? "", c);
                for (const n of c.children) scopes.set(`${c.attrs.name}/${n.attrs.name}`, n);
            } else if (c.attrs.name) scopes.set(c.attrs.name, c);
        }
        const loader = new TextureLoader();
        const textures = new Map<string, Texture>();
        const loadTexture = (file: string, srgb: boolean): Texture => {
            const key = `${file}|${srgb}`;
            let t = textures.get(key);
            if (!t) {
                loader.srgb = srgb;
                t = loader.load(file.startsWith("/") || /^[A-Za-z]:/.test(file) ? file : baseDir + file);
                textures.set(key, t);
            }
            return t;
        };

        const valueOf = (n: XmlNode, name: string): number[] | undefined => {
            const input = n.children.find((c) => c.tag === "input" && c.attrs.name === name);
            return input?.attrs.value !== undefined ? numbers(input.attrs.value) : undefined;
        };

        // Resolves the node an input is connected to (within `graph` when the connection is inside a nodegraph).
        const resolveNode = (node: XmlNode | undefined, graph: string): Resolved => {
            if (!node) return {};
            switch (node.tag) {
                case "constant": return { value: valueOf(node, "value") };
                case "image":
                case "tiledimage": {
                    const file = node.children.find((c) => c.tag === "input" && c.attrs.name === "file");
                    if (!file?.attrs.value) { warnings.push(`${node.tag} '${node.attrs.name}' has no file`); return {}; }
                    const tiling = valueOf(node, "uvtiling") ?? [1, 1];
                    const offset = valueOf(node, "uvoffset") ?? [0, 0];
                    return {
                        texture: { file: file.attrs.value, colorspace: file.attrs.colorspace ?? node.attrs.colorspace ?? "", tiling: [tiling[0] ?? 1, tiling[1] ?? 1], offset: [offset[0] ?? 0, offset[1] ?? 0] },
                    };
                }
                case "multiply": {
                    const a = resolveInput(node, "in1", graph), b = resolveInput(node, "in2", graph);
                    if (a.texture && b.value) return { ...a, scale: b.value };
                    if (b.texture && a.value) return { ...b, scale: a.value };
                    if (a.value && b.value) return { value: a.value.map((v, i) => v * (b.value![i] ?? b.value![0]!)) };
                    warnings.push(`multiply '${node.attrs.name}': only an image times a constant is supported`);
                    return {};
                }
                case "normalmap": {
                    const r = resolveInput(node, "in", graph);
                    const scale = valueOf(node, "scale");
                    return scale ? { ...r, scale } : r;
                }
                default:
                    warnings.push(`unsupported node '${node.attrs.name}' (${node.tag}); the input keeps its default`);
                    return {};
            }
        };
        const resolveInput = (shader: XmlNode, name: string, graph: string): Resolved => {
            const input = shader.children.find((c) => c.tag === "input" && c.attrs.name === name);
            if (!input) return {};
            if (input.attrs.value !== undefined) return { value: numbers(input.attrs.value) };
            if (input.attrs.nodename) return resolveNode(scopes.get(graph ? `${graph}/${input.attrs.nodename}` : input.attrs.nodename), graph);
            if (input.attrs.nodegraph) {
                const g = graphs.get(input.attrs.nodegraph);
                const out = g?.children.find((c) => c.tag === "output" && (!input.attrs.output || c.attrs.name === input.attrs.output));
                if (out?.attrs.nodename) return resolveNode(scopes.get(`${input.attrs.nodegraph}/${out.attrs.nodename}`), input.attrs.nodegraph);
                warnings.push(`input '${name}': nodegraph '${input.attrs.nodegraph}' has no usable output`);
            }
            return {};
        };

        const toTexture = (r: Resolved, srgbDefault: boolean): Texture | null => {
            if (!r.texture) return null;
            const cs = r.texture.colorspace;
            const t = loadTexture(r.texture.file, cs ? /srgb/i.test(cs) : srgbDefault);
            t.repeat = [r.texture.tiling[0], r.texture.tiling[1]];
            t.offset = [r.texture.offset[0], r.texture.offset[1]];
            return t;
        };

        const build = (shader: XmlNode, name: string): OpenPBRMaterial => {
            const m = new OpenPBRMaterial();
            m.name = name;
            const color = (input: string, setColor: (c: Color) => void, setMap?: (t: Texture | null) => void): void => {
                const r = resolveInput(shader, input, "");
                const v = r.value ?? r.scale;
                if (v && v.length >= 3) setColor(new Color(v[0]!, v[1]!, v[2]!));
                else if (r.texture) setColor(new Color(1, 1, 1));
                if (setMap) setMap(toTexture(r, true));
            };
            const scalar = (input: string, set: (v: number) => void, scale = 1): void => {
                const v = resolveInput(shader, input, "").value;
                if (v && v.length > 0) set(v[0]! * scale);
            };
            // roughness / metalness may be images: packed into one metal-roughness texture (G = roughness, B = metalness).
            let roughImage: Resolved | null = null, metalImage: Resolved | null = null;
            const scalarOrImage = (input: string, kind: "rough" | "metal", set: (v: number) => void): void => {
                const r = resolveInput(shader, input, "");
                if (r.texture) { if (kind === "rough") roughImage = r; else metalImage = r; set(r.scale?.[0] ?? 1); }
                else if (r.value && r.value.length > 0) set(r.value[0]!);
            };
            const normal = (input: string): void => {
                const r = resolveInput(shader, input, "");
                const t = toTexture(r, false);
                if (t) { m.normalMap = t; if (r.scale) m.normalScale = r.scale[0]!; }
            };
            const emissionFrom = (input: string, scaleInput: string | null, unit = 1): void => {
                color(input, (c) => m.emissionColor.copy(c), (t) => { m.emissionMap = t; });
                if (scaleInput) scalar(scaleInput, (v) => { m.emissionLuminance = v * unit; });
                else m.emissionLuminance = unit;
            };

            switch (shader.tag) {
                case "open_pbr_surface":
                    scalar("base_weight", (v) => { m.baseWeight = v; });
                    color("base_color", (c) => m.baseColor.copy(c), (t) => { m.baseColorMap = t; });
                    scalarOrImage("base_metalness", "metal", (v) => { m.baseMetalness = v; });
                    scalar("specular_weight", (v) => { m.specularWeight = v; });
                    color("specular_color", (c) => m.specularColor.copy(c));
                    scalarOrImage("specular_roughness", "rough", (v) => { m.specularRoughness = v; });
                    scalar("specular_ior", (v) => { m.specularIor = v; });
                    scalar("specular_roughness_anisotropy", (v) => { m.specularRoughnessAnisotropy = v; });
                    scalar("transmission_weight", (v) => { m.transmissionWeight = v; });
                    color("transmission_color", (c) => m.transmissionColor.copy(c));
                    scalar("transmission_depth", (v) => { m.transmissionDepth = v; });
                    scalar("subsurface_weight", (v) => { m.subsurfaceWeight = v; });
                    color("subsurface_color", (c) => m.subsurfaceColor.copy(c));
                    scalar("subsurface_radius", (v) => { m.subsurfaceRadius = v; });
                    scalar("fuzz_weight", (v) => { m.fuzzWeight = v; });
                    color("fuzz_color", (c) => m.fuzzColor.copy(c));
                    scalar("fuzz_roughness", (v) => { m.fuzzRoughness = v; });
                    scalar("coat_weight", (v) => { m.coatWeight = v; });
                    scalar("coat_roughness", (v) => { m.coatRoughness = v; });
                    scalar("coat_ior", (v) => { m.coatIor = v; });
                    scalar("thin_film_weight", (v) => { m.thinFilmWeight = v; });
                    scalar("thin_film_thickness", (v) => { m.thinFilmThickness = v * 1000; });   // micrometres in OpenPBR
                    scalar("thin_film_ior", (v) => { m.thinFilmIor = v; });
                    emissionFrom("emission_color", "emission_luminance");
                    scalar("geometry_opacity", (v) => { m.geometryOpacity = v; });
                    normal("geometry_normal");
                    break;
                case "standard_surface": {
                    scalar("base", (v) => { m.baseWeight = v; });
                    color("base_color", (c) => m.baseColor.copy(c), (t) => { m.baseColorMap = t; });
                    scalarOrImage("metalness", "metal", (v) => { m.baseMetalness = v; });
                    scalar("specular", (v) => { m.specularWeight = v; });
                    color("specular_color", (c) => m.specularColor.copy(c));
                    scalarOrImage("specular_roughness", "rough", (v) => { m.specularRoughness = v; });
                    scalar("specular_IOR", (v) => { m.specularIor = v; });
                    scalar("specular_anisotropy", (v) => { m.specularRoughnessAnisotropy = v; });
                    scalar("specular_rotation", (v) => { m.anisotropyAngle = v * 2 * Math.PI; });
                    scalar("transmission", (v) => { m.transmissionWeight = v; });
                    color("transmission_color", (c) => m.transmissionColor.copy(c));
                    scalar("transmission_depth", (v) => { m.transmissionDepth = v; });
                    scalar("subsurface", (v) => { m.subsurfaceWeight = v; });
                    color("subsurface_color", (c) => m.subsurfaceColor.copy(c));
                    const radius = resolveInput(shader, "subsurface_radius", "").value;
                    const scale = resolveInput(shader, "subsurface_scale", "").value?.[0] ?? 1;
                    if (radius && radius.length >= 3) m.subsurfaceRadius = (radius[0]! + radius[1]! + radius[2]!) / 3 * scale * 0.01;   // scene units are metres, the radius is in centimetre-like units
                    scalar("sheen", (v) => { m.fuzzWeight = v; });
                    color("sheen_color", (c) => m.fuzzColor.copy(c));
                    scalar("sheen_roughness", (v) => { m.fuzzRoughness = v; });
                    scalar("coat", (v) => { m.coatWeight = v; });
                    scalar("coat_roughness", (v) => { m.coatRoughness = v; });
                    scalar("coat_IOR", (v) => { m.coatIor = v; });
                    const film = resolveInput(shader, "thin_film_thickness", "").value?.[0] ?? 0;
                    if (film > 0) { m.thinFilmWeight = 1; m.thinFilmThickness = film; }
                    scalar("thin_film_IOR", (v) => { m.thinFilmIor = v; });
                    emissionFrom("emission_color", "emission");
                    const opacity = resolveInput(shader, "opacity", "").value;
                    if (opacity && opacity.length > 0) m.geometryOpacity = (opacity[0]! + (opacity[1] ?? opacity[0]!) + (opacity[2] ?? opacity[0]!)) / 3;
                    normal("normal");
                    break;
                }
                case "gltf_pbr":
                    color("base_color", (c) => m.baseColor.copy(c), (t) => { m.baseColorMap = t; });
                    scalarOrImage("metallic", "metal", (v) => { m.baseMetalness = v; });
                    scalarOrImage("roughness", "rough", (v) => { m.specularRoughness = v; });
                    scalar("ior", (v) => { m.specularIor = v; });
                    scalar("clearcoat", (v) => { m.coatWeight = v; });
                    scalar("clearcoat_roughness", (v) => { m.coatRoughness = v; });
                    scalar("transmission", (v) => { m.transmissionWeight = v; });
                    scalar("iridescence", (v) => { m.thinFilmWeight = v; });
                    scalar("iridescence_ior", (v) => { m.thinFilmIor = v; });
                    scalar("iridescence_thickness", (v) => { m.thinFilmThickness = v; });
                    color("sheen_color", (c) => m.fuzzColor.copy(c));
                    scalar("sheen_roughness", (v) => { m.fuzzRoughness = v; });
                    if (resolveInput(shader, "sheen_color", "").value) m.fuzzWeight = 1;
                    emissionFrom("emissive", "emissive_strength");
                    scalar("alpha", (v) => { m.geometryOpacity = v; });
                    normal("normal");
                    break;
                case "UsdPreviewSurface":
                    color("diffuseColor", (c) => m.baseColor.copy(c), (t) => { m.baseColorMap = t; });
                    scalarOrImage("metallic", "metal", (v) => { m.baseMetalness = v; });
                    scalarOrImage("roughness", "rough", (v) => { m.specularRoughness = v; });
                    scalar("ior", (v) => { m.specularIor = v; });
                    scalar("clearcoat", (v) => { m.coatWeight = v; });
                    scalar("clearcoatRoughness", (v) => { m.coatRoughness = v; });
                    emissionFrom("emissiveColor", null);
                    scalar("opacity", (v) => { m.geometryOpacity = v; });
                    normal("normal");
                    break;
            }
            if (roughImage || metalImage) m.metalRoughnessMap = packMetalRoughness(roughImage ? toTexture(roughImage, false) : null, metalImage ? toTexture(metalImage, false) : null);
            m.needsUpdate = true;
            return m;
        };

        const materials = new Map<string, OpenPBRMaterial>();
        const shaderOf = (name: string): XmlNode | undefined => {
            const n = scopes.get(name);
            return n && SURFACE_SHADERS.has(n.tag) ? n : undefined;
        };
        for (const c of doc.children) {
            if (c.tag !== "surfacematerial") continue;
            const input = c.children.find((i) => i.tag === "input" && i.attrs.name === "surfaceshader");
            const shader = input?.attrs.nodename ? shaderOf(input.attrs.nodename) : undefined;
            if (shader) materials.set(c.attrs.name ?? shader.attrs.name ?? "material", build(shader, c.attrs.name ?? ""));
            else warnings.push(`surfacematerial '${c.attrs.name}': its surfaceshader is missing or not one of ${[...SURFACE_SHADERS].join(", ")}`);
        }
        if (materials.size === 0) {
            for (const c of doc.children) if (SURFACE_SHADERS.has(c.tag)) materials.set(c.attrs.name ?? c.tag, build(c, c.attrs.name ?? ""));
        }
        for (const c of doc.children) {
            if (c.tag !== "surfacematerial" && c.tag !== "nodegraph" && !SURFACE_SHADERS.has(c.tag) && c.tag !== "look" && c.tag !== "materialassign") {
                if (!["image", "tiledimage", "constant", "multiply", "normalmap", "texcoord", "output"].includes(c.tag)) warnings.push(`top level element <${c.tag}> ignored`);
            }
        }
        return { materials, warnings };
    }
}

/** A texture with the roughness image in G and the metalness image in B (the glTF packing the renderer reads); a missing image leaves 255. */
function packMetalRoughness(rough: Texture | null, metal: Texture | null): Texture {
    const a = rough ?? metal!;
    const w = Math.max(rough?.width ?? 1, metal?.width ?? 1), h = Math.max(rough?.height ?? 1, metal?.height ?? 1);
    const out = new Uint8Array(w * h * 4);
    const sample = (t: Texture | null, x: number, y: number): number => {
        if (!t?.data) return 255;
        const sx = Math.min(t.width - 1, Math.floor(x * t.width / w)), sy = Math.min(t.height - 1, Math.floor(y * t.height / h));
        return (t.data as Uint8Array)[(sy * t.width + sx) * 4]!;
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            out[o] = 255; out[o + 1] = sample(rough, x, y); out[o + 2] = sample(metal, x, y); out[o + 3] = 255;
        }
    }
    const t = new Texture(out, w, h, "rgba8");
    t.colorSpace = "linear";
    t.repeat = [...a.repeat] as [number, number];
    t.offset = [...a.offset] as [number, number];
    t.name = "materialx metal-roughness";
    t.needsUpdate = true;
    return t;
}
