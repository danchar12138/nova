"""bindgen: generates the V8 bindings and engine/bindings/generated/nova-native.d.ts from annotated C++ headers.

Annotations (one per declaration, on the line above it):
    // @struct   a plain struct whose fields are bool, integers, float, double, std::string, std::vector<T>, std::array<T, N>
    //           or other @struct types. A trailing `// text` on a field becomes its JSDoc (put units there).
    // @fn       a free function in nova::script::api. Parameters: the types above, `std::span<const uint8_t>` or
    //           `const T&` of those. Return: void, a plain type, or Result<T> / Result<void> (errors become JS exceptions).
`///` lines directly above the annotation become JSDoc.

Usage: python tools/bindgen/bindgen.py [--check]
--check regenerates in memory and exits 2 when a generated file differs from disk (used by `nova lint`).
"""
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

STRUCT_HEADERS = [REPO / "native/gpu/include/nova/gpu/gpu.h", REPO / "native/script/api/asset_api.h", REPO / "native/script/api/vgeo_api.h", REPO / "native/script/api/geometry_api.h", REPO / "native/script/api/vtex_api.h", REPO / "native/physics/include/nova/physics/physics.h", REPO / "native/nav/include/nova/nav/nav.h", REPO / "native/anim/include/nova/anim/anim.h", REPO / "native/ui/include/nova/ui/ui.h", REPO / "native/audio/include/nova/audio/audio.h"]
STRUCT_INCLUDES = ["nova/gpu/gpu.h", "../api/asset_api.h", "../api/vgeo_api.h", "../api/geometry_api.h", "../api/vtex_api.h", "nova/physics/physics.h", "nova/nav/nav.h", "nova/anim/anim.h", "nova/ui/ui.h", "nova/audio/audio.h"]
CPP_OUT = REPO / "native/script/generated/bindings.cpp"
FN_HEADERS = [REPO / "native/script/api/gpu_api.h", REPO / "native/script/api/asset_api.h", REPO / "native/script/api/vgeo_api.h", REPO / "native/script/api/geometry_api.h", REPO / "native/script/api/vtex_api.h", REPO / "native/script/api/physics_api.h", REPO / "native/script/api/nav_api.h", REPO / "native/script/api/anim_api.h", REPO / "native/script/api/ui_api.h", REPO / "native/script/api/audio_api.h", REPO / "native/script/api/sim_api.h", REPO / "native/script/api/app_api.h"]
DTS_OUT = REPO / "engine/bindings/generated/nova-native.d.ts"
GPU_OUT = DTS_OUT.with_name("gpu-contract.ts")
HDR_OUT = REPO / "native/script/generated/bind_structs.h"

PRIMITIVE_TS = {
    "bool": "boolean", "std::string": "string", "float": "number", "double": "number",
    "int8_t": "number", "uint8_t": "number", "int16_t": "number", "uint16_t": "number",
    "int32_t": "number", "uint32_t": "number", "int64_t": "number", "uint64_t": "number",
    "int": "number", "unsigned": "number", "size_t": "number",
}


def strip_cv(text):
    text = re.sub(r"^\s*const\s+", "", text)
    text = text.replace("&", "")
    return re.sub(r"\s+", " ", text).strip()


class Struct:
    def __init__(self, name, ns, doc):
        self.name, self.ns, self.doc, self.fields = name, ns, doc, []

    @property
    def cpp(self):
        return f"{self.ns}::{self.name}" if self.ns else self.name


class Function:
    def __init__(self, name, ret, params, doc):
        self.name, self.ret, self.params, self.doc = name, ret, params, doc


def split_args(text):
    out, depth, cur = [], 0, ""
    for ch in text:
        if ch in "<(":
            depth += 1
        elif ch in ">)":
            depth -= 1
        if ch == "," and depth == 0:
            out.append(cur.strip())
            cur = ""
        else:
            cur += ch
    if cur.strip():
        out.append(cur.strip())
    return out


def parse_structs(path):
    lines = path.read_text(encoding="utf-8").splitlines()
    structs, ns, doc, i = [], "", [], 0
    while i < len(lines):
        line = lines[i].strip()
        m = re.match(r"namespace\s+nova::([\w:]+)\s*\{", line)
        if m:
            ns = m.group(1)
        if line.startswith("///"):
            doc.append(line[3:].strip())
        elif line == "// @struct":
            i += 1
            while not lines[i].strip().startswith("struct "):
                if lines[i].strip().startswith("///"):
                    doc.append(lines[i].strip()[3:].strip())
                i += 1
            name = re.match(r"struct\s+(\w+)", lines[i].strip()).group(1)
            st = Struct(name, ns, doc)
            doc = []
            i += 1
            while not lines[i].strip().startswith("};"):
                raw = lines[i].strip()
                i += 1
                if not raw or raw.startswith("//") or raw.startswith("///"):
                    continue
                # clang-format may wrap the type or initializer. An annotated field ends at its semicolon.
                while not raw.partition("//")[0].rstrip().endswith(";"):
                    if i >= len(lines) or lines[i].strip().startswith("};"):
                        raise SystemExit(f"bindgen: missing ';' after '{raw}' in struct {name} ({path})")
                    raw = raw.partition("//")[0].rstrip() + " " + lines[i].strip()
                    i += 1
                raw, _, comment = raw.partition("//")
                comment = comment.strip()
                raw = raw.strip().rstrip(";").strip()
                raw = re.sub(r"\s*=\s*.*$", "", raw) if "=" in raw else raw
                m = re.match(r"(.+?)\s+(\w+)$", raw)
                if not m:
                    raise SystemExit(f"bindgen: cannot parse field '{raw}' in struct {name} ({path})")
                st.fields.append((strip_cv(m.group(1)), m.group(2), comment))
            structs.append(st)
        elif line and not line.startswith("//"):
            doc = []
        i += 1
    return structs


def parse_functions(path):
    text = path.read_text(encoding="utf-8")
    functions = []
    for m in re.finditer(r"((?:///[^\n]*\n)*)\s*// @fn\n((?:///[^\n]*\n)*)\s*([^;]+?\))\s*;", text):
        doc = [l.strip()[3:].strip() for l in (m.group(1) + m.group(2)).splitlines() if l.strip().startswith("///")]
        decl = " ".join(m.group(3).split())
        fm = re.match(r"(.+?)\s+(\w+)\((.*)\)$", decl)
        if not fm:
            raise SystemExit(f"bindgen: cannot parse function '{decl}' ({path})")
        params = []
        for p in split_args(fm.group(3)):
            pm = re.match(r"(.+?)\s*(\w+)$", p)
            params.append((strip_cv(pm.group(1)), pm.group(2)))
        functions.append(Function(fm.group(2), strip_cv(fm.group(1)), params, doc))
    return functions


# ---------------------------------------------------------------------------------------------------- TS types

def ts_type(cpp, structs, *, input_value=False):
    cpp = strip_cv(cpp)
    if cpp in PRIMITIVE_TS:
        return PRIMITIVE_TS[cpp]
    if cpp in ("std::vector<uint8_t>", "ReadbackBytes", "BufferTransfer"):
        return "ArrayBuffer"
    if cpp == "std::span<const uint8_t>":
        return "ArrayBufferView | ArrayBuffer"
    if cpp == "std::span<uint8_t>":
        return "ArrayBufferView | ArrayBuffer"
    m = re.match(r"std::vector<(.+)>$", cpp)
    if m:
        # fromJs accepts matching typed views. toJs returns ordinary arrays.
        typed = {"float": "Float32Array", "double": "Float64Array", "int32_t": "Int32Array", "uint32_t": "Uint32Array"}
        if input_value and m[1] in typed:
            return f"number[] | {typed[m[1]]}"
        return f"{ts_type(m.group(1), structs)}[]"
    m = re.match(r"std::array<(.+),\s*(\d+)>$", cpp)
    if m:
        return "[" + ", ".join([ts_type(m.group(1), structs)] * int(m.group(2))) + "]"
    short = cpp.split("::")[-1]
    if short in structs:
        return short
    raise SystemExit(f"bindgen: unsupported type '{cpp}'")


def jsdoc(lines, indent="", extra=None):
    items = list(lines) + (extra or [])
    if not items:
        return ""
    if len(items) == 1:
        return f"{indent}/** {items[0]} */\n"
    return f"{indent}/**\n" + "".join(f"{indent} * {l}\n" for l in items) + f"{indent} */\n"


def referenced_structs(types, by_name):
    pending, seen = list(types), set()
    while pending:
        for name in re.findall(r"\w+", pending.pop()):
            if name in by_name and name not in seen:
                seen.add(name)
                pending.extend(t for t, _, _ in by_name[name].fields)
    return seen


GPU_FIELDS = {
    "TextureDesc": {"format": "GpuTextureFormat"},
    "GraphicsPipelineDesc": {"colorFormats": "GpuColorFormat[]", "depthFormat": "GpuDepthFormat",
                             "cull": "GpuCull", "blend": "GpuBlend", "depthCompare": "GpuDepthCompare"},
    "SamplerDesc": {**dict.fromkeys(("filter", "minFilter", "magFilter", "mipFilter"), "GpuFilter"),
                    **dict.fromkeys(("address", "addressU", "addressV", "addressW"), "GpuAddress")},
}


def gpu_contract(header, source):
    """Consume the complete native tables. Fail on unknown syntax instead of silently omitting an option."""
    def extract(pattern, text):
        match = re.search(pattern, text, re.S)
        if not match:
            raise SystemExit(f"bindgen: missing GPU definition {pattern}")
        return match[1]

    def table(name, row):
        body = extract(rf'\b{name}\[\]\s*=\s*\{{(.*?)\}};', source)
        values = {}
        for item in re.split(r'(?<=\}),', body):
            if not item.strip():
                continue
            match = re.fullmatch(row, item.strip())
            if not match or match[1] in values:
                raise SystemExit(f"bindgen: malformed or duplicate GPU entry {name}: {item}")
            values[match[1]] = match.groups()[-1]
        if not values:
            raise SystemExit(f"bindgen: empty GPU table {name}")
        return values

    limit = int(extract(r'\bkMaxParamBytes\s*=\s*(\d+)\s*;', header))
    if not limit or limit % 4:
        raise SystemExit("bindgen: GPU root constants need whole 32-bit words")
    advice = ''.join(json.loads(part) for part in re.findall(r'"[^"]*"', extract(r'\bkParamAdvice\s*=\s*(.*?);', header)))
    budget = f"Reflected b0 parameter block limit is {limit} bytes including padding. {advice}"
    out = ["// Generated by tools/bindgen/bindgen.py from native/gpu gpu.h and gpu.cpp. Do not edit.\n\n"]

    def union(name, names, doc):
        values = ' | '.join(map(json.dumps, names))
        if not values:
            raise SystemExit(f"bindgen: empty GPU type {name}")
        out.append(f"/** {doc} */\nexport type {name} = {values};\n\n")

    formats = table('kFormats', r'\{"(\w+)",\s*nvrhi::Format::\w+,\s*FormatRole::(Color|Depth|Compressed)\}')
    union('GpuTextureFormat', formats, 'Exact TextureDesc.format names. Block-compressed formats support sampling and copies only.')
    for role in ('Color', 'Depth'):
        union(f'Gpu{role}Format', (key for key, kind in formats.items() if kind == role), f'{role} attachment formats for GraphicsPipelineDesc.')
    out.append('/** Format roles for checking dynamic names before allocating textures. */\n')
    out.append('export const GpuFormatRoles = Object.freeze({\n')
    for key, kind in formats.items():
        out.append(f'    {key}: "{kind}",\n')
    out.append('} as const);\n\n')
    for key, doc in [('DepthCompare', 'Depth test comparisons.'), ('Cull', 'Raster face culling modes.'),
                     ('Blend', 'Raster blend modes.'), ('Filter', 'Sampler filters.'), ('Address', 'Sampler address modes.')]:
        union('Gpu' + key, table('k' + key, r'\{"(\w+)",\s*[\w:]+\}'), doc)
    for name in ('BufferUsage', 'TextureUsage'):
        body = extract(rf'namespace {name}\s*\{{\s*enum\s*:\s*uint32_t\s*\{{(.*?)\}};', header)
        out.append(f'/** {name[:-5]} usage bits. Combine with `|`. */\nexport const {name} = {{\n')
        flags = set()
        for item in body.strip().splitlines():
            pair = re.fullmatch(r'\s*(\w+)\s*=\s*(\d+),\s*(?://\s*(.*))?', item)
            if not pair or int(pair[2]) in flags or int(pair[2]).bit_count() != 1:
                raise SystemExit(f'bindgen: invalid {name} entry {item}')
            flags.add(int(pair[2]))
            if pair[3]:
                out.append(jsdoc([pair[3]], '    '))
            out.append(f'    {pair[1]}: {pair[2]},\n')
        out.append('} as const;\n\n')
    default = extract(r'struct TextureDesc\s*\{[^}]*?\bformat\s*=\s*"(\w+)";', header)
    if default not in formats:
        raise SystemExit(f'bindgen: unknown TextureDesc default {default}')
    out.append(f'/** Default for omitted TextureDesc.format. */\nexport const DefaultGpuTextureFormat = "{default}";\n\n')
    out.append(f'/** {budget} */\nexport const MaxGpuParamBytes = {limit};\n\n')
    out.append(f'/** Shader values keyed by field name. {budget} */\nexport type ParamValues = Record<string, unknown>;\n')
    depth = ", ".join(key for key, kind in formats.items() if kind == "Depth")
    format_doc = f"Exact {{@link GpuTextureFormat}}, default {default}. Depth targets use TextureUsage.DepthStencil with {depth}."
    return ''.join(out), budget, format_doc


def gen_dts(structs, functions, budget, format_doc):
    by_name = {s.name: s for s in structs}
    inputs = referenced_structs((t for f in functions for t, _ in f.params), by_name)
    outputs = referenced_structs((f.ret for f in functions), by_name)
    input_only = inputs - outputs
    out = ["// Generated by tools/bindgen/bindgen.py from the annotated C++ headers. Do not edit.\n",
           "// The raw native API of the engine (L1). Prefer the wrappers in `nova/gpu`; scripts normally never import this.\n\n"]
    names = sorted({name.removesuffix("[]") for fields in GPU_FIELDS.values() for name in fields.values()})
    out.append('import type { ' + ', '.join(names) + ' } from "./gpu-contract";\n\n')
    for s in structs:
        out.append(jsdoc(s.doc))
        out.append(f"export interface {s.name} {{\n")
        for ftype, fname, comment in s.fields:
            if s.cpp == "gpu::TextureDesc" and fname == "format":
                comment = format_doc
            out.append(jsdoc([comment] if comment else [], "  "))
            field_type = ts_type(ftype, by_name, input_value=s.name in input_only)
            if s.ns == "gpu":
                field_type = GPU_FIELDS.get(s.name, {}).get(fname, field_type)
            out.append(f"  {fname}?: {field_type};\n")
        out.append("}\n\n")
    out.append("export interface Native {\n")
    for f in functions:
        ret = f.ret
        m = re.match(r"Result<(.+)>$", ret)
        inner = m.group(1) if m else ret
        ret_ts = "void" if inner == "void" else ts_type(inner, by_name)
        params = ", ".join(f"{n}: {ts_type(t, by_name, input_value=True)}" for t, n in f.params)
        throws = ["@throws an Error with a `code` property such as `NV-GPU-0007` when the call fails."] if m else []
        if f.name in ("gpuDispatch", "gpuDispatchIndirect", "gpuDraw", "gpuCreateComputePipeline", "gpuCreateGraphicsPipeline"):
            throws.insert(0, budget)
        out.append(jsdoc(f.doc, "  ", throws))
        out.append(f"  {f.name}({params}): {ret_ts};\n")
    out.append("  /** Writes a log record. level: 1 debug, 2 info, 3 warn, 4 error. */\n  log(level: number, text: string): void;\n")
    out.append("  /** Monotonic milliseconds since the process started. */\n  nowMs(): number;\n")
    out.append("  /** Unix time in milliseconds. */\n  unixMs(): number;\n")
    out.append("  /** Maps a position in the bundled JS to the original TS source, or null. */\n  mapPosition(file: string, line: number, column: number): [string, number, number, string] | null;\n")
    out.append("  /** Reports an object that was garbage collected without dispose() (NV-LEAK-0001). */\n  reportLeak(kind: string, name: string, created: string): void;\n")
    out.append("  utf8Encode(text: string): Uint8Array;\n  utf8Decode(bytes: Uint8Array): string;\n")
    out.append("}\n\n/** The native object; the `nova-native` module exports it. */\nexport declare const native: Native;\n")
    return "".join(out)


# ---------------------------------------------------------------------------------------------------- C++ glue

def gen_cpp(structs, functions):
    by_name = {s.name: s for s in structs}
    out = ['// Generated by tools/bindgen/bindgen.py from the annotated C++ headers. Do not edit.\n',
           '#include "../src/bind_runtime.h"\n' + ''.join(f'#include "../api/{h.name}"\n' for h in FN_HEADERS) + '\nnamespace nova::script {\nnamespace bind {\n\n']
    for s in structs:
        names = ", ".join(f'"{n}"' for _, n, _ in s.fields)
        out.append(f"bool fromJs(Ctx& c, v8::Local<v8::Value> v, {s.cpp}& out, const std::string& what) {{\n")
        out.append("    if (v->IsUndefined()) return true;\n")
        out.append(f'    if (!v->IsObject() || v->IsArray()) return typeError(c, what + " must be an object, got " + describe(v));\n')
        out.append("    v8::Local<v8::Object> obj = v.As<v8::Object>();\n")
        out.append(f"    static const char* const known[] = {{{names}}};\n")
        out.append("    if (!checkKnownFields(c, obj, known, what)) return false;\n")
        out.append("    v8::Local<v8::Value> f;\n")
        for ftype, fname, _ in s.fields:
            out.append(f'    if (!obj->Get(c.context, fromUtf8(c.isolate, "{fname}")).ToLocal(&f)) return false;\n')
            out.append(f'    if (!f->IsUndefined() && !fromJs(c, f, out.{fname}, what + ".{fname}")) return false;\n')
        out.append("    return true;\n}\n\n")
        out.append(f"v8::Local<v8::Value> toJs(Ctx& c, const {s.cpp}& v) {{\n")
        out.append("    v8::Local<v8::Object> obj = v8::Object::New(c.isolate);\n")
        for ftype, fname, _ in s.fields:
            out.append(f'    setField(c, obj, "{fname}", toJs(c, v.{fname}));\n')
        out.append("    return obj;\n}\n\n")

    out.append("}  // namespace bind\n\nnamespace {\n\nusing namespace bind;\n\n")

    def cpp_decl_type(t):
        t = strip_cv(t)
        if t == "std::span<const uint8_t>":
            return t
        return t

    for f in functions:
        out.append(f"void fn_{f.name}(const v8::FunctionCallbackInfo<v8::Value>& args) {{\n")
        out.append("    Ctx c{args.GetIsolate(), args.GetIsolate()->GetCurrentContext()};\n")
        out.append(f"    if (args.Length() < {len(f.params)}) {{\n")
        sig = ", ".join(n for _, n in f.params)
        out.append(f'        typeError(c, "{f.name}({sig}) needs {len(f.params)} argument(s), got " + std::to_string(args.Length()));\n        return;\n    }}\n')
        call_args = []
        for i, (t, n) in enumerate(f.params):
            out.append(f"    {cpp_decl_type(t)} a{i}{{}};\n")
            out.append(f'    if (!fromJs(c, args[{i}], a{i}, "{f.name}({n})")) return;\n')
            call_args.append(f"a{i}")
        call = f"api::{f.name}({', '.join(call_args)})"
        m = re.match(r"Result<(.+)>$", f.ret)
        if m:
            inner = m.group(1)
            out.append(f"    auto r = {call};\n    if (!r) {{\n        throwResultError(c, r.error());\n        return;\n    }}\n")
            if inner != "void":
                out.append("    args.GetReturnValue().Set(toJs(c, r.value()));\n")
        elif f.ret == "void":
            out.append(f"    {call};\n")
        else:
            out.append(f"    args.GetReturnValue().Set(toJs(c, {call}));\n")
        out.append("}\n\n")
    out.append("}  // namespace\n\n")
    out.append("void installGeneratedBindings(v8::Isolate* isolate, v8::Local<v8::Context> context, v8::Local<v8::Object> native) {\n")
    for f in functions:
        out.append(f'    native->Set(context, fromUtf8(isolate, "{f.name}"), v8::Function::New(context, fn_{f.name}).ToLocalChecked()).Check();\n')
    out.append("}\n\n}  // namespace nova::script\n")
    return "".join(out)


def gen_header(structs):
    includes = "".join(f'#include "{inc}"\n' for inc in STRUCT_INCLUDES)
    out = ["// Generated by tools/bindgen/bindgen.py from the annotated C++ headers. Do not edit.\n#pragma once\n\n#include <v8.h>\n\n#include <string>\n\n" + includes + "\nnamespace nova::script::bind {\n\nstruct Ctx;\n\n"]
    for s in structs:
        out.append(f"bool fromJs(Ctx& c, v8::Local<v8::Value> v, {s.cpp}& out, const std::string& what);\n")
        out.append(f"v8::Local<v8::Value> toJs(Ctx& c, const {s.cpp}& v);\n")
    out.append("\n}  // namespace nova::script::bind\n")
    return "".join(out)



def generate():
    structs = [s for h in STRUCT_HEADERS for s in parse_structs(h)]
    functions = [f for h in FN_HEADERS for f in parse_functions(h)]
    gpu, budget, format_doc = gpu_contract((REPO / "native/gpu/include/nova/gpu/gpu.h").read_text(encoding="utf-8"),
                               (REPO / "native/gpu/src/gpu.cpp").read_text(encoding="utf-8"))
    return gen_cpp(structs, functions), gen_dts(structs, functions, budget, format_doc), structs, functions, gen_header(structs), gpu


def main(argv):
    cpp, dts, structs, functions, hdr, gpu = generate()
    outputs = ((CPP_OUT, cpp), (DTS_OUT, dts), (HDR_OUT, hdr), (GPU_OUT, gpu))
    if "--check" in argv:
        stale = []
        for path, text in outputs:
            if not path.exists() or path.read_text(encoding="utf-8").replace("\r\n", "\n") != text:
                stale.append(str(path.relative_to(REPO)))
        print(json.dumps({"stale": stale}))
        return 2 if stale else 0
    for path, text in outputs:
        if path.exists() and path.read_bytes() == text.encode("utf-8"):
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")
    print(json.dumps({"bindgen": "ok", "structs": len(structs), "functions": len(functions)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
