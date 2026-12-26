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
    let m: RegExpExecArray | null, end = 0;
    while ((m = re.exec(text))) {
        if (text.slice(end, m.index).trim()) throw new Error(`MaterialX: unsupported XML at offset ${end}`);
        end = re.lastIndex;
        if (m[1]) {
            if (stack.length === 1 || stack.pop()!.tag !== m[1]) throw new Error(`MaterialX: mismatched closing tag </${m[1]}>`);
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
    if (stack.length !== 1 || text.slice(end).trim() || root.children.length !== 1 || root.children[0]!.tag !== "materialx")
        throw new Error("MaterialX: expected one complete <materialx> document");
    return root.children[0]!;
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
    /** Explicit model approximations and unused top-level elements. Broken or unsupported connected inputs throw. */
    warnings: string[];
}

const SURFACE_SHADERS = new Set(["open_pbr_surface", "standard_surface", "gltf_pbr", "UsdPreviewSurface"]);

function numbers(text: string): number[] {
    const result = text.split(/[\s,]+/).filter((s) => s.length > 0).map(Number);
    if (!result.length || !result.every(Number.isFinite)) throw new Error(`MaterialX: invalid numeric value '${text}'`);
    return result;
}

/** Directory part of a path. */
function dirname(path: string): string {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return i < 0 ? "" : path.slice(0, i + 1);
}

/** Imports MaterialX (.mtlx) documents into OpenPBRMaterial objects: `load(path)` reads a file, `parse(text, baseDir)` takes the XML text.
 * Accepts open_pbr_surface and approximate standard_surface, gltf_pbr and UsdPreviewSurface mappings.
 * Supports numeric constants, image/tiledimage, multiply and normalmap. Scalar texture inputs sample red.
 * Omitted inputs use Nova defaults. Unsupported surface inputs, cycles and missing connections throw.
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
            if (c.attrs.name && (scopes.has(c.attrs.name) || graphs.has(c.attrs.name))) throw new Error(`MaterialX: duplicate name '${c.attrs.name}'`);
            if (c.tag === "nodegraph") {
                graphs.set(c.attrs.name ?? "", c);
                for (const n of c.children) {
                    const key = `${c.attrs.name}/${n.attrs.name}`;
                    if (scopes.has(key)) throw new Error(`MaterialX: duplicate name '${key}'`);
                    scopes.set(key, n);
                }
            } else if (c.attrs.name) scopes.set(c.attrs.name, c);
        }
        const loader = new TextureLoader();
        const textures = new Map<string, Texture>();
        const active = new Set<XmlNode>();
        const consumed = new Set<XmlNode>();
        const findInput = (node: XmlNode, name: string): XmlNode | undefined => {
            const input = node.children.find(c => c.tag === "input" && c.attrs.name === name);
            if (input) consumed.add(input);
            return input;
        };
        const checkInputs = (node: XmlNode): void => {
            for (const input of node.children) {
                if (input.tag === "input" && !consumed.has(input))
                    throw new Error(`MaterialX: ${node.tag} '${node.attrs.name}' unsupported or duplicate input '${input.attrs.name}'`);
            }
        };
        const valueOf = (n: XmlNode, name: string): number[] | undefined => {
            const input = findInput(n, name);
            if (input && input.attrs.value === undefined) throw new Error(`MaterialX: expected constant ${n.attrs.name}.${name}`);
            return input?.attrs.value !== undefined ? numbers(input.attrs.value) : undefined;
        };

        // Resolves the node an input is connected to (within `graph` when the connection is inside a nodegraph).
        const resolveNode = (key: string, graph: string): Resolved => {
            const node = scopes.get(key);
            if (!node) throw new Error(`MaterialX: missing node '${key}'`);
            if (active.has(node)) throw new Error(`MaterialX: cyclic connection at '${key}'`);
            active.add(node);
            const result = evaluate(node, graph);
            active.delete(node);
            checkInputs(node);
            return result;
        };
        const evaluate = (node: XmlNode, graph: string): Resolved => {
            switch (node.tag) {
                case "constant": {
                    const value = valueOf(node, "value");
                    if (!value) throw new Error(`MaterialX: constant '${node.attrs.name}' has no value`);
                    return { value };
                }
                case "image":
                case "tiledimage": {
                    const file = findInput(node, "file");
                    if (!file?.attrs.value) throw new Error(`MaterialX: ${node.tag} '${node.attrs.name}' has no file`);
                    const tiling = valueOf(node, "uvtiling") ?? [1, 1];
                    const offset = valueOf(node, "uvoffset") ?? [0, 0];
                    if (tiling.length !== 2 || offset.length !== 2) throw new Error(`MaterialX: '${node.attrs.name}' UV tiling and offset require two components`);
                    return {
                        texture: { file: file.attrs.value, colorspace: file.attrs.colorspace ?? node.attrs.colorspace ?? "", tiling: [tiling[0] ?? 1, tiling[1] ?? 1], offset: [offset[0] ?? 0, offset[1] ?? 0] },
                    };
                }
                case "multiply": {
                    const a = resolveInput(node, "in1", graph), b = resolveInput(node, "in2", graph);
                    const multiply = (x: number[], y: number[]): number[] => {
                        if (x.length !== y.length && x.length !== 1 && y.length !== 1) throw new Error(`MaterialX: incompatible multiply inputs '${node.attrs.name}'`);
                        return Array.from({ length: Math.max(x.length, y.length) }, (_, i) => (x[i] ?? x[0]!) * (y[i] ?? y[0]!));
                    };
                    if (a.texture && b.value) return { ...a, scale: multiply(a.scale ?? [1], b.value) };
                    if (b.texture && a.value) return { ...b, scale: multiply(b.scale ?? [1], a.value) };
                    if (a.value && b.value) return { value: multiply(a.value, b.value) };
                    throw new Error(`MaterialX: multiply '${node.attrs.name}' requires constants or an image times a constant`);
                }
                case "normalmap": {
                    const r = resolveInput(node, "in", graph);
                    const scale = valueOf(node, "scale");
                    if (!r.texture || r.scale || (scale && scale.length !== 1)) throw new Error(`MaterialX: normalmap '${node.attrs.name}' requires an image and optional scalar scale`);
                    return scale ? { ...r, scale } : r;
                }
                default:
                    throw new Error(`MaterialX: unsupported node '${node.attrs.name}' (${node.tag})`);
            }
        };
        const resolveInput = (shader: XmlNode, name: string, graph: string): Resolved => {
            const input = findInput(shader, name);
            if (!input) return {};
            if ([input.attrs.value, input.attrs.nodename, input.attrs.nodegraph].filter(v => v !== undefined).length !== 1)
                throw new Error(`MaterialX: '${shader.attrs.name}.${name}' requires exactly one value or connection`);
            if (input.attrs.value !== undefined) return { value: numbers(input.attrs.value) };
            if (input.attrs.nodename) return resolveNode(graph ? `${graph}/${input.attrs.nodename}` : input.attrs.nodename, graph);
            if (input.attrs.nodegraph) {
                const g = graphs.get(input.attrs.nodegraph);
                const outputs = g?.children.filter((c) => c.tag === "output" && (!input.attrs.output || c.attrs.name === input.attrs.output));
                const out = outputs?.length === 1 ? outputs[0] : undefined;
                if (out?.attrs.nodename) return resolveNode(`${input.attrs.nodegraph}/${out.attrs.nodename}`, input.attrs.nodegraph);
                throw new Error(`MaterialX: input '${name}': nodegraph '${input.attrs.nodegraph}' has no usable output`);
            }
            throw new Error(`MaterialX: '${shader.attrs.name}.${name}' has no supported value or connection`);
        };

        const toTexture = (r: Resolved, srgbDefault: boolean): Texture | null => {
            if (!r.texture) return null;
            const { file, colorspace, tiling, offset } = r.texture;
            const cs = colorspace.toLowerCase();
            if (cs && !["srgb_texture", "srgb", "lin_rec709", "linear", "raw"].includes(cs))
                throw new Error(`MaterialX: unsupported colorspace '${cs}' for '${file}'`);
            const srgb = cs ? cs.startsWith("srgb") : srgbDefault;
            const key = JSON.stringify([file, srgb, tiling, offset]);
            let t = textures.get(key);
            if (!t) {
                loader.srgb = srgb;
                t = loader.load(file.startsWith("/") || /^[A-Za-z]:/.test(file) ? file : baseDir + file);
                t.repeat = [...tiling]; t.offset = [...offset];
                textures.set(key, t);
            }
            return t;
        };

        const build = (shader: XmlNode, name: string): OpenPBRMaterial => {
            const m = new OpenPBRMaterial();
            m.name = name;
            const color = (input: string, setColor: (c: Color) => void, setMap?: (t: Texture | null) => void): void => {
                const r = resolveInput(shader, input, "");
                const v = r.value ?? r.scale;
                if (r.texture && !setMap) throw new Error(`MaterialX: '${name}.${input}' does not accept textures`);
                if (v && v.length !== 3 && !(r.texture && v.length === 1)) throw new Error(`MaterialX: '${name}.${input}' requires RGB`);
                if (v) setColor(new Color(v[0]!, v[1] ?? v[0]!, v[2] ?? v[0]!));
                else if (r.texture) setColor(new Color(1, 1, 1));
                if (setMap) setMap(toTexture(r, true));
            };
            const constant = (input: string, ...sizes: number[]): number[] | undefined => {
                const r = resolveInput(shader, input, "");
                if (r.texture || (r.value && !sizes.includes(r.value.length)))
                    throw new Error(`MaterialX: '${name}.${input}' requires ${sizes.join(" or ")} constant components`);
                return r.value;
            };
            const scalar = (input: string, set: (v: number) => void): void => {
                const v = constant(input, 1);
                if (v) set(v[0]!);
            };
            const scalarOrImage = (input: string, kind: "rough" | "metal", set: (v: number) => void): void => {
                const r = resolveInput(shader, input, "");
                const v = r.value ?? r.scale;
                if (v && v.length !== 1) throw new Error(`MaterialX: '${name}.${input}' requires a scalar or red-channel map`);
                if (r.texture) {
                    if (kind === "rough") m.specularRoughnessMap = toTexture(r, false);
                    else m.baseMetalnessMap = toTexture(r, false);
                    set(v?.[0] ?? 1);
                } else if (v) set(v[0]!);
            };
            const normal = (input: string): void => {
                const r = resolveInput(shader, input, "");
                if (r.value) throw new Error(`MaterialX: '${name}.${input}' requires a normal texture`);
                const t = toTexture(r, false);
                if (t) { m.normalMap = t; if (r.scale) m.normalScale = r.scale[0]!; }
            };
            const emissionFrom = (input: string, scaleInput: string | null, unit = 1): void => {
                color(input, (c) => m.emissionColor.copy(c), (t) => { m.emissionMap = t; });
                if (scaleInput) scalar(scaleInput, (v) => { m.emissionLuminance = v * unit; });
                else if (shader.children.some(c => c.tag === "input" && c.attrs.name === input)) m.emissionLuminance = unit;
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
                    const radius = constant("subsurface_radius", 3);
                    const scale = constant("subsurface_scale", 1)?.[0];
                    if (radius || scale !== undefined) {
                        warnings.push(`${name}: subsurface_radius averaged as centimetres and scaled to metres`);
                        m.subsurfaceRadius = (radius ? (radius[0]! + radius[1]! + radius[2]!) / 3 : 1) * (scale ?? 1) * 0.01;
                    }
                    scalar("sheen", (v) => { m.fuzzWeight = v; });
                    color("sheen_color", (c) => m.fuzzColor.copy(c));
                    scalar("sheen_roughness", (v) => { m.fuzzRoughness = v; });
                    scalar("coat", (v) => { m.coatWeight = v; });
                    scalar("coat_roughness", (v) => { m.coatRoughness = v; });
                    scalar("coat_IOR", (v) => { m.coatIor = v; });
                    const film = constant("thin_film_thickness", 1)?.[0] ?? 0;
                    if (film > 0) { m.thinFilmWeight = 1; m.thinFilmThickness = film; }
                    scalar("thin_film_IOR", (v) => { m.thinFilmIor = v; });
                    emissionFrom("emission_color", "emission");
                    const opacity = constant("opacity", 1, 3);
                    if (opacity?.some(v => v !== opacity[0])) throw new Error(`MaterialX: '${name}.opacity' requires equal RGB channels`);
                    if (opacity) m.geometryOpacity = opacity[0]!;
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
                    color("sheen_color", (c) => { m.fuzzColor.copy(c); m.fuzzWeight = 1; });
                    scalar("sheen_roughness", (v) => { m.fuzzRoughness = v; });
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
            if (m.geometryOpacity < 1) m.transparent = true;
            checkInputs(shader);
            if (shader.tag !== "open_pbr_surface") warnings.push(`${shader.tag} '${name}': mapped to the OpenPBR subset; omitted inputs retain Nova defaults`);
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
            if (!shader) throw new Error(`MaterialX: surfacematerial '${c.attrs.name}' requires a supported surfaceshader, got '${input?.attrs.nodename}'`);
            if (input) consumed.add(input);
            checkInputs(c);
            const name = c.attrs.name ?? shader.attrs.name ?? "material";
            materials.set(name, build(shader, name));
        }
        if (!materials.size) {
            for (const c of doc.children) if (SURFACE_SHADERS.has(c.tag)) materials.set(c.attrs.name ?? c.tag, build(c, c.attrs.name ?? c.tag));
        }
        if (!materials.size) throw new Error(`MaterialX: expected a surface shader: ${[...SURFACE_SHADERS].join(", ")}`);
        for (const c of doc.children) {
            if (!SURFACE_SHADERS.has(c.tag) && !["surfacematerial", "nodegraph", "image", "tiledimage", "constant", "multiply", "normalmap"].includes(c.tag))
                warnings.push(`top level element <${c.tag}> ignored`);
        }
        return { materials, warnings };
    }
}
