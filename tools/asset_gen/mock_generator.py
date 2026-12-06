"""Mock asset generator: the reference implementation of the generator plugin protocol (PLAN 7.5) that needs no model and no network.

Protocol: `nova asset gen` starts the generator with the request JSON on stdin, e.g.
    {"id": "crate1", "type": "model", "prompt": "wooden crate", "seed": 3, "params": {}, "output_dir": "<absolute dir>"}
The generator writes its files into `output_dir` and prints, as the LAST line of stdout, a JSON manifest:
    {"ok": true, "generator": "mock", "files": [{"path": "crate1.glb", "kind": "model"}], "meta": {...}}
or {"ok": false, "error": "..."} when it cannot do the job. Paths are relative to output_dir. Everything else on stdout/stderr is ignored (log freely).

The mock makes a texture (type "texture": bricks, planks, stone, grass or noise picked by prompt words), a model (type "model": crate, barrel, ball or
tower picked by prompt words, textured, one meter scale, standing on the origin) or a sound (type "audio": beep, hit or noise), deterministic for the seed.
"""
import json
import math
import os
import random
import struct
import sys
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import numpy as np  # noqa: E402

import glbwriter  # noqa: E402


def smooth_noise(size, cells, rng):
    """Tileable value noise 0..1 of size x size from a coarse random grid (bilinear, smoothstep)."""
    grid = rng.random((cells, cells))
    t = (np.arange(size) / size) * cells
    i0 = np.floor(t).astype(int) % cells
    i1 = (i0 + 1) % cells
    f = t - np.floor(t)
    f = f * f * (3 - 2 * f)
    a = grid[np.ix_(i0, i0)] * (1 - f)[None, :] + grid[np.ix_(i0, i1)] * f[None, :]
    b = grid[np.ix_(i1, i0)] * (1 - f)[None, :] + grid[np.ix_(i1, i1)] * f[None, :]
    return a * (1 - f)[:, None] + b * f[:, None]


def make_texture(prompt, seed, size=256):
    rng = np.random.default_rng(seed)
    words = prompt.lower()
    n = smooth_noise(size, 8, rng) * 0.6 + smooth_noise(size, 32, rng) * 0.4
    y, x = np.mgrid[0:size, 0:size] / size
    if "brick" in words or "wall" in words:
        row = np.floor(y * 8)
        u = (x * 4 + (row % 2) * 0.5) % 1
        v = (y * 8) % 1
        edge = np.minimum(np.minimum(u, 1 - u), np.minimum(v, 1 - v) * 1.8)
        mortar = np.clip(1 - edge / 0.08, 0, 1)[..., None]
        brick = np.array([0.55, 0.24, 0.17]) * (0.8 + 0.4 * n[..., None])
        return brick * (1 - mortar) + np.array([0.62, 0.6, 0.56]) * mortar
    if "wood" in words or "plank" in words:
        grain = np.sin((x * 10 + n * 3 + np.floor(y * 6) * 1.3) * math.pi * 2) * 0.5 + 0.5
        base = np.array([0.36, 0.22, 0.12]) * (1 - grain[..., None] * 0.4) + np.array([0.55, 0.38, 0.22]) * (grain[..., None] * 0.4 + 0.2)
        gap = np.clip(1 - np.minimum((y * 6) % 1, 1 - (y * 6) % 1) / 0.04, 0, 1)[..., None]
        return base * (1 - gap * 0.8)
    if "stone" in words or "rock" in words:
        return np.array([0.34, 0.33, 0.32]) + (np.array([0.62, 0.6, 0.57]) - np.array([0.34, 0.33, 0.32])) * n[..., None]
    if "grass" in words:
        return np.array([0.22, 0.42, 0.14]) + (np.array([0.4, 0.58, 0.2]) - np.array([0.22, 0.42, 0.14])) * n[..., None]
    return np.stack([0.25 + 0.5 * n, 0.25 + 0.5 * np.roll(n, 31, 0), 0.25 + 0.5 * np.roll(n, 57, 1)], -1)


def generate_texture(req, out):
    from nova_tools.pngio import write_png
    size = int(req.get("params", {}).get("size", 256))
    name = f"{req['id']}.png"
    write_png(out / name, np.clip(make_texture(req["prompt"], req.get("seed", 0), size), 0, 1))
    return [{"path": name, "kind": "texture"}]


def generate_model(req, out):
    from nova_tools.pngio import write_png
    words = req["prompt"].lower()
    seed = req.get("seed", 0)
    tex_name = f"{req['id']}_color.png"
    tex_prompt = "wood" if ("crate" in words or "wood" in words) else ("stone" if "tower" in words else "noise")
    write_png(out / tex_name, np.clip(make_texture(tex_prompt, seed, 256), 0, 1))
    if "barrel" in words or "cylinder" in words:
        mesh = glbwriter.cylinder(0.35, 0.9, 20, 0.0)
    elif "ball" in words or "sphere" in words:
        mesh = glbwriter.sphere(0.4, 12, 24, (0, 0.4, 0))
    elif "tower" in words:
        mesh = glbwriter.box((1.6, 4.0, 1.6), (0, 2.0, 0))
    else:
        mesh = glbwriter.box((1.0, 1.0, 1.0), (0, 0.5, 0))
    mesh["name"] = req["id"]
    material = {"name": req["id"], "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicFactor": 0.0, "roughnessFactor": 0.75}}
    name = f"{req['id']}.glb"
    glbwriter.write_glb(out / name, [mesh], [material], [{"uri": tex_name}])
    return [{"path": name, "kind": "model"}, {"path": tex_name, "kind": "texture"}]


def generate_audio(req, out):
    words = req["prompt"].lower()
    rate = 44100
    rng = random.Random(req.get("seed", 0))
    seconds = float(req.get("params", {}).get("seconds", 0.5))
    n = int(rate * seconds)
    samples = []
    for i in range(n):
        t = i / rate
        if "hit" in words or "thud" in words:
            env = math.exp(-t * 18)
            v = env * (math.sin(2 * math.pi * 90 * t) * 0.7 + (rng.random() * 2 - 1) * 0.3 * math.exp(-t * 60))
        elif "noise" in words or "wind" in words:
            v = (rng.random() * 2 - 1) * 0.3 * min(1.0, t * 10) * min(1.0, (seconds - t) * 10)
        else:
            env = min(1.0, t * 100) * min(1.0, (seconds - t) * 20)
            v = 0.5 * env * math.sin(2 * math.pi * 440 * t)
        samples.append(int(max(-1, min(1, v)) * 32000))
    name = f"{req['id']}.wav"
    with wave.open(str(out / name), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack(f"<{n}h", *samples))
    return [{"path": name, "kind": "audio"}]


def main():
    try:
        req = json.loads(sys.stdin.read())
        out = Path(req["output_dir"])
        out.mkdir(parents=True, exist_ok=True)
        kind = req["type"]
        func = {"texture": generate_texture, "model": generate_model, "audio": generate_audio}.get(kind)
        if func is None:
            print(json.dumps({"ok": False, "error": f"the mock generator makes texture, model and audio, not '{kind}'"}))
            return 1
        print(f"mock: generating {kind} '{req['prompt']}'", file=sys.stderr)
        files = func(req, out)
        print(json.dumps({"ok": True, "generator": "mock", "files": files, "meta": {"seed": req.get("seed", 0), "prompt": req["prompt"]}}))
        return 0
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
