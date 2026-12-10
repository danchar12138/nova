import base64
import json
import struct
import tempfile
import unittest
from pathlib import Path

from .asset_doctor import doctor


def model(path, height, triangles):
    positions = [0, 0, 0, 1, 0, 0, 0, height, 0] * triangles
    raw = struct.pack("<" + "f" * len(positions), *positions)
    path.write_text(json.dumps({
        "asset": {"version": "2.0"},
        "buffers": [{"uri": "data:application/octet-stream;base64," + base64.b64encode(raw).decode(), "byteLength": len(raw)}],
        "bufferViews": [{"buffer": 0, "byteLength": len(raw)}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "type": "VEC3", "count": 3 * triangles,
                       "min": [0, 0, 0], "max": [1, height, 0]}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "nodes": [{"mesh": 0}], "scenes": [{"nodes": [0]}], "scene": 0,
    }), encoding="utf-8")


class AssetDoctorTests(unittest.TestCase):
    def test_declared_use_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "door.gltf"
            model(path, 2, 2)
            model(path.with_name("door-lod.gltf"), 2, 1)
            self.assertIn("doctor-declaration", {f["code"] for f in doctor(path).errors})
            meta = {"schema": "nova.asset-doctor/1", "source": "test-generated", "license": "test fixture",
                    "use": "pedestrian door", "heightMeters": [1.9, 2.2], "triangleBudget": 2,
                    "lods": ["door-lod.gltf"], "rayTracing": "full"}
            sidecar = path.with_name("door.gltf.asset.json")
            sidecar.write_text(json.dumps(meta), encoding="utf-8")
            report = doctor(path)
            self.assertFalse(report.errors)
            self.assertEqual(report.stats["rayTracing"], {"declared": "full", "runtimeVerified": False})
            meta.update(license="", triangleBudget=1, heightMeters=[4, 5], lods=["door.gltf"])
            sidecar.write_text(json.dumps(meta), encoding="utf-8")
            self.assertEqual({f["code"] for f in doctor(path).errors},
                             {"doctor-budget", "doctor-lod", "doctor-provenance", "doctor-scale"})


if __name__ == "__main__":
    unittest.main()
