"""ComfyUI adapter (example generator plugin, PLAN 7.5): turns a `texture` request into an image made by a local ComfyUI server.

The request's `params.workflow` is a ComfyUI API-format workflow (a JSON object); "{prompt}" and "{seed}" inside its strings are replaced by the
request's prompt and seed. The server address is `params.server` or the environment variable NOVA_COMFYUI_URL (default http://127.0.0.1:8188).
The first image of the finished job is saved as <id>.png. When the server cannot be reached the manifest is {"ok": false, "error": ...}.
This adapter needs a running ComfyUI and is not part of the automatic acceptance (the protocol itself is covered by the mock generator).
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


def substitute(value, prompt, seed):
    if isinstance(value, str):
        return value.replace("{prompt}", prompt).replace("{seed}", str(seed))
    if isinstance(value, list):
        return [substitute(v, prompt, seed) for v in value]
    if isinstance(value, dict):
        return {k: substitute(v, prompt, seed) for k, v in value.items()}
    return value


def main():
    req = json.loads(sys.stdin.read())
    params = req.get("params", {})
    server = params.get("server") or os.environ.get("NOVA_COMFYUI_URL", "http://127.0.0.1:8188")
    if req.get("type") != "texture":
        print(json.dumps({"ok": False, "error": "the ComfyUI adapter makes textures"}))
        return 1
    if "workflow" not in params:
        print(json.dumps({"ok": False, "error": "params.workflow (a ComfyUI API workflow) is required"}))
        return 1
    workflow = substitute(params["workflow"], req["prompt"], req.get("seed", 0))
    try:
        body = json.dumps({"prompt": workflow}).encode("utf-8")
        job = json.load(urllib.request.urlopen(urllib.request.Request(server + "/prompt", body, {"Content-Type": "application/json"}), timeout=10))
        pid = job["prompt_id"]
        deadline = time.time() + float(params.get("timeout", 300))
        while time.time() < deadline:
            history = json.load(urllib.request.urlopen(f"{server}/history/{pid}", timeout=10))
            if pid in history:
                for output in history[pid].get("outputs", {}).values():
                    for image in output.get("images", []):
                        query = urllib.parse.urlencode({"filename": image["filename"], "subfolder": image.get("subfolder", ""), "type": image.get("type", "output")})
                        data = urllib.request.urlopen(f"{server}/view?{query}", timeout=30).read()
                        name = f"{req['id']}.png"
                        (Path(req["output_dir"]) / name).write_bytes(data)
                        print(json.dumps({"ok": True, "generator": "comfyui", "files": [{"path": name, "kind": "texture"}], "meta": {"server": server, "prompt_id": pid}}))
                        return 0
                print(json.dumps({"ok": False, "error": "the workflow finished without an image output"}))
                return 1
            time.sleep(1.0)
        print(json.dumps({"ok": False, "error": "the ComfyUI job did not finish in time"}))
        return 1
    except (urllib.error.URLError, OSError, KeyError, ValueError) as e:
        print(json.dumps({"ok": False, "error": f"ComfyUI at {server} is not usable: {e}"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
