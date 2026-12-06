"""A deliberately flawed asset set with a known list of problems (P13-4), plus clean controls that must produce no warnings.

make_bad_set(dir) writes the files and returns {file name: [rule codes the validation report must name]}. check_bad_set(dir, expected) validates
every file and returns the list of misses (a missing code, or a finding on a clean control).
"""
import math
import struct
import sys
import wave
from pathlib import Path

import numpy as np

from .asset_validate import validate
from .common import REPO
from .pngio import write_png

sys.path.insert(0, str(REPO / "tools" / "asset_gen"))
import glbwriter as gw  # noqa: E402

MAT = {"name": "paint", "pbrMetallicRoughness": {"baseColorFactor": [0.6, 0.4, 0.3, 1], "metallicFactor": 0.0, "roughnessFactor": 0.7}}


def wav(path, samples, rate=44100):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack(f"<{len(samples)}h", *[int(max(-1, min(1, s)) * 32767) for s in samples]))


def make_bad_set(out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    expected = {}

    def glb(name, meshes, materials=None, images=None, codes=()):
        gw.write_glb(out / name, meshes, materials if materials is not None else [MAT], images)
        expected[name] = list(codes)

    glb("good_crate.glb", [gw.box()])
    glb("scale_cm.glb", [gw.box((3000, 3000, 3000), (0, 1500, 0))], codes=["scale-large"])
    glb("scale_tiny.glb", [gw.box((0.002, 0.002, 0.002), (0, 0.001, 0))], codes=["scale-small"])
    glb("lying_zup.glb", [gw.box((1.0, 0.1, 6.0), (0, 0.05, 0))], codes=["axis"])
    glb("tall_pole.glb", [gw.box((0.1, 4.0, 0.1), (0, 2.0, 0))], codes=["axis"])
    glb("black_mirror.glb", [gw.box()], [{"name": "ink", "pbrMetallicRoughness": {"baseColorFactor": [0.001, 0.001, 0.001, 1], "metallicFactor": 0.5, "roughnessFactor": 0.0}}],
        codes=["base-color-dark", "metalness-intermediate", "roughness-zero"])
    glb("white_hot.glb", [gw.box()], [{"name": "lamp", "pbrMetallicRoughness": {"baseColorFactor": [1, 1, 1, 1], "metallicFactor": 0.0, "roughnessFactor": 0.5},
                                       "extensions": {"KHR_materials_emissive_strength": {"emissiveStrength": 500}}}], codes=["base-color-bright", "emissive-bright"])
    textured = {"name": "wood", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicFactor": 0.0, "roughnessFactor": 0.7}}
    glb("no_uv.glb", [gw.box(uv=False, normals=False)], [textured], [{"uri": "wood_missing.png"}], codes=["missing-uv", "missing-normals", "missing-texture"])
    glb("unused_image.glb", [gw.box()], [MAT], [{"uri": "blank.png"}], codes=["texture-unused"])
    nan_box = gw.box()
    nan_box["positions"][3] = (math.nan, 0.0, 0.0)
    glb("nan_vertex.glb", [nan_box], codes=["nan-position"])
    bad_index = gw.box()
    bad_index["indices"][5] = 999
    glb("bad_index.glb", [bad_index], codes=["index-out-of-range"])
    flat = gw.box()
    flat["positions"] = [(0.0, 0.0, 0.0)] * 24
    glb("collapsed.glb", [flat], codes=["degenerate-triangles"])
    glb("empty.glb", [{"positions": [(0, 0, 0), (1, 0, 0), (0, 1, 0)], "indices": [], "material": 0}], codes=["no-geometry"])
    (out / "broken.glb").write_bytes(b"glTF\x02\x00\x00\x00\x20\x00\x00\x00not a real file")
    expected["broken.glb"] = ["unreadable"]
    # textures
    write_png(out / "blank.png", np.full((64, 64, 3), 0.5, np.float32))
    expected["blank.png"] = ["texture-blank"]
    rng = np.random.default_rng(1)
    write_png(out / "odd_300x200.png", rng.random((200, 300, 3)).astype(np.float32))
    expected["odd_300x200.png"] = ["texture-npot"]
    write_png(out / "wall_normal.png", np.clip(0.5 + 0.25 * rng.standard_normal((64, 64, 3)), 0, 1).astype(np.float32) * np.array([0.3, 0.9, 0.3], np.float32))
    expected["wall_normal.png"] = ["normal-map-invalid"]
    (out / "corrupt.png").write_bytes(bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) + b"\x00\x00\x00\x0dIHDR" + b"\x00" * 30)
    expected["corrupt.png"] = ["bad-texture"]
    write_png(out / "good_albedo.png", rng.random((64, 64, 3)).astype(np.float32) * 0.5 + 0.25)
    expected["good_albedo.png"] = []
    # sounds
    t = np.arange(22050) / 44100
    wav(out / "good_tone.wav", 0.5 * np.sin(2 * math.pi * 440 * t))
    expected["good_tone.wav"] = []
    wav(out / "silent.wav", np.zeros(22050))
    expected["silent.wav"] = ["audio-silent"]
    wav(out / "clipped.wav", np.clip(4 * np.sin(2 * math.pi * 220 * t), -1, 1))
    expected["clipped.wav"] = ["audio-clipping"]
    wav(out / "dc_offset.wav", 0.2 * np.sin(2 * math.pi * 440 * t) + 0.3)
    expected["dc_offset.wav"] = ["audio-dc-offset"]
    return expected


def check_bad_set(out, expected):
    """Returns (misses, details): misses are human readable strings; details maps file -> the codes the report named."""
    out = Path(out)
    misses, details = [], {}
    for name, codes in expected.items():
        report = validate(out / name)
        named = sorted({f["code"] for f in report.findings})
        details[name] = named
        for c in codes:
            if c not in named:
                misses.append(f"{name}: expected '{c}', the report names {named}")
        if not codes:
            loud = [f for f in report.findings if f["severity"] != "info"]
            if loud:
                misses.append(f"{name}: a clean control got {[f['code'] for f in loud]}")
    return misses, details
