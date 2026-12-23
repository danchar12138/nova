import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from .asset_structure import describe
from .cmd_asset import cmd_inspect
from .test_asset_doctor import model


class AssetStructureTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "structure.gltf"
        model(self.path, 2, 2)
        self.doc = json.loads(self.path.read_bytes())

    def read(self):
        self.path.write_text(json.dumps(self.doc), encoding="utf-8")
        return describe(self.path)

    def test_world_bounds_per_scene_and_reused_mesh(self):
        self.doc.update(nodes=[dict(children=[1], translation=[3, 0, 0], scale=[-2, 1, 1]),
                               dict(mesh=0, translation=[1, 0, 0]), dict(mesh=0, translation=[4, 0, 0])],
                        scenes=[dict(nodes=[0, 2]), dict(nodes=[2])])
        first, second = self.read()["scenes"]
        self.assertEqual(first["worldBounds"], [[-1, 0, 0], [5, 2, 0]])
        self.assertEqual(first["largestAxisGapMeters"], [3, 0, 0])
        self.assertEqual(first["trianglesByNode"], 4)
        self.assertEqual(second["trianglesByNode"], 2)
        self.assertEqual(second["worldBounds"], [[4, 0, 0], [5, 2, 0]])

    def test_unknown_bounds_do_not_look_like_contact(self):
        self.doc["accessors"][0]["normalized"] = True
        self.assertIsNone(self.read()["scenes"][0]["largestAxisGapMeters"])
        del self.doc["accessors"][0]["min"]
        self.assertIsNone(self.read()["scenes"][0]["worldBounds"])

    def test_bad_graph_is_not_counted(self):
        for children in ([0], [-1], [2], [True]):
            self.doc["nodes"][0]["children"] = children
            with self.assertRaises(ValueError):
                self.read()
        self.doc["nodes"][0].pop("children")
        self.doc["scenes"][0]["nodes"] = [0, 0]
        with self.assertRaises(ValueError):
            self.read()

    def test_compact_and_file_reports(self):
        self.doc["accessors"].append(dict(min=[0.25], max=[0.75]))
        self.doc["animations"] = [dict(name="clip", channels=[{}], samplers=[dict(input=1)])]
        self.doc["skins"] = [dict(joints=[0])]
        self.read()
        target = self.path.with_suffix(".json")
        with contextlib.redirect_stdout(io.StringIO()) as stream:
            self.assertEqual(cmd_inspect([str(self.path), "--report", str(target)]), 0)
        brief = json.loads(stream.getvalue())
        data = json.loads(target.read_bytes())
        self.assertEqual(data["assessment"], brief["assessment"])
        self.assertEqual(data["animations"][0]["timeRangeSeconds"], [0.25, 0.75])
        self.assertEqual(brief["skins"], [1])
        self.assertNotIn("instances", brief["scenes"][0])
        self.assertEqual(len(data["scenes"][0]["instances"]), 1)
