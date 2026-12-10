import base64
import json
import struct
import tempfile
import unittest
from pathlib import Path

from PIL import Image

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
    def test_surface_audit_measures_world_units_and_flags_reversed_normals(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "panel.gltf"
            model(path, 2, 1)
            doc = json.loads(path.read_text(encoding="utf-8"))
            buffer = doc["buffers"][0]
            data = base64.b64decode(buffer["uri"].split(",", 1)[1])
            for semantic, kind, values in (("NORMAL", "VEC3", [0, 0, -1] * 3), ("TEXCOORD_1", "VEC2", [0, 0, 1, 0, 0, 1])):
                raw = struct.pack("<" + "f" * len(values), *values)
                view = len(doc["bufferViews"])
                doc["bufferViews"].append({"buffer": 0, "byteOffset": len(data), "byteLength": len(raw)})
                doc["meshes"][0]["primitives"][0]["attributes"][semantic] = len(doc["accessors"])
                doc["accessors"].append({"bufferView": view, "componentType": 5126, "type": kind, "count": 3})
                data += raw
            buffer.update(uri="data:application/octet-stream;base64," + base64.b64encode(data).decode(), byteLength=len(data))
            doc["nodes"][0]["scale"] = [2, 2, 2]
            doc["meshes"][0]["primitives"][0]["material"] = 0
            doc["materials"] = [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0, "texCoord": 1}}}]
            doc["textures"] = [{"source": 0}]
            doc["images"] = [{"uri": "panel.png"}]
            Image.new("RGB", (64, 128), (110, 110, 110)).save(path.with_suffix(".png"))
            path.write_text(json.dumps(doc), encoding="utf-8")
            meta = {"schema": "nova.asset-doctor/1", "source": "test-generated", "license": "test fixture", "use": "panel",
                    "heightMeters": [3.9, 4.1], "triangleBudget": 1, "lods": [], "lodExemption": "single triangle",
                    "rayTracing": "full", "baseTexelsPerMeter": [36, 48]}
            path.with_suffix(".gltf.asset.json").write_text(json.dumps(meta), encoding="utf-8")
            report = doctor(path)
            self.assertFalse(report.errors, report.findings)
            self.assertAlmostEqual(report.stats["texelsPerMeter"][0]["value"], 32)
            self.assertTrue({"doctor-density", "doctor-normal-direction"} <= {f["code"] for f in report.findings})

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
