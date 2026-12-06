"""Image-to-3D adapter (example generator plugin, PLAN 7.5): sends a picture to an image-to-3D service and saves the returned glTF/GLB model.

The request's `params.image` is the path of the input picture; the service is `params.server` or the environment variable NOVA_IMAGE3D_URL. The
service contract is deliberately small: POST the raw image bytes (Content-Type image/png) and receive a .glb in the response body. Wrap TRELLIS,
Hunyuan3D or any other model in such a server (a 20 line script) and this adapter drives it. When no service is configured or reachable the manifest is
{"ok": false, "error": ...}. The model is imported and validated like any other (scale, axis, missing UVs ... are reported by the validation report).
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path


def main():
    req = json.loads(sys.stdin.read())
    params = req.get("params", {})
    server = params.get("server") or os.environ.get("NOVA_IMAGE3D_URL")
    if req.get("type") != "model":
        print(json.dumps({"ok": False, "error": "the image-to-3D adapter makes models"}))
        return 1
    if not server:
        print(json.dumps({"ok": False, "error": "no image-to-3D service configured (params.server or NOVA_IMAGE3D_URL)"}))
        return 1
    image = Path(params.get("image", ""))
    if not image.is_file():
        print(json.dumps({"ok": False, "error": f"params.image '{image}' is not a file"}))
        return 1
    try:
        request = urllib.request.Request(server, image.read_bytes(), {"Content-Type": "image/png"})
        data = urllib.request.urlopen(request, timeout=float(params.get("timeout", 600))).read()
    except (urllib.error.URLError, OSError) as e:
        print(json.dumps({"ok": False, "error": f"the service at {server} is not usable: {e}"}))
        return 1
    if data[:4] != b"glTF":
        print(json.dumps({"ok": False, "error": "the service did not return a GLB file"}))
        return 1
    name = f"{req['id']}.glb"
    (Path(req["output_dir"]) / name).write_bytes(data)
    print(json.dumps({"ok": True, "generator": "image3d", "files": [{"path": name, "kind": "model"}], "meta": {"server": server, "image": str(image)}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
