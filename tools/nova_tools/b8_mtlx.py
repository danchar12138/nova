"""Writes the B8 materials (bench/scenes/b8-materials/src/materials.ts) as MaterialX documents, one open_pbr_surface per file: the input of the importer check."""
import re
from pathlib import Path

CAMEL = re.compile(r"([A-Z])")
COLOR_KEYS = {"baseColor", "specularColor", "fuzzColor", "transmissionColor", "subsurfaceColor"}


def snake(name):
    return CAMEL.sub(lambda m: "_" + m.group(1).lower(), name)


def parse_table(ts_path):
    text = Path(ts_path).read_text(encoding="utf-8")
    mats = []
    for name, body, sun in re.findall(r'\{ name: "(\w+)", params: \{(.*?)\}, sun: (true|false) \}', text):
        params = {k: (int(v, 16) if v.startswith("0x") else float(v)) for k, v in re.findall(r"(\w+): (0x[0-9a-fA-F]+|[-\d.]+)", body)}
        mats.append((name, params, sun == "true"))
    return mats


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def write_all(ts_path, out_dir):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for name, params, _ in parse_table(ts_path):
        lines = []
        for key, value in params.items():
            mx = snake(key)
            if key in COLOR_KEYS:
                rgb = [srgb_to_linear(((int(value) >> s) & 255) / 255) for s in (16, 8, 0)]
                lines.append(f'    <input name="{mx}" type="color3" value="{rgb[0]:.6f}, {rgb[1]:.6f}, {rgb[2]:.6f}" />')
            else:
                if key == "thinFilmThickness":
                    value = value / 1000.0   # OpenPBR: micrometres
                lines.append(f'    <input name="{mx}" type="float" value="{value}" />')
        doc = ('<?xml version="1.0"?>\n<materialx version="1.39">\n  <open_pbr_surface name="%s_shader" type="surfaceshader">\n%s\n  </open_pbr_surface>\n'
               '  <surfacematerial name="%s" type="material">\n    <input name="surfaceshader" type="surfaceshader" nodename="%s_shader" />\n  </surfacematerial>\n</materialx>\n') % (name, "\n".join(lines), name, name)
        (out / f"{name}.mtlx").write_text(doc, encoding="utf-8", newline="\n")
    return out
