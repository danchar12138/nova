"""Fail-closed reuse rules for independent reference captures."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_reference_understory import validate_capture_provenance


class CaptureProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.source = "nova-source"
        self.data = {"outdoor-rig.json": "rig", "outdoor-captures.json": "captures"}
        self.verifier = {"verify_reference_understory.py": "understory", "verify_reference_combined.py": "combined"}
        self.saved = {"source_sha256": self.source, "data_sha256": self.data,
                      "verifier_sha256": self.verifier, "base_commit": "abc123"}

    def test_accepts_identical_capture_and_reference_contract(self):
        self.assertEqual(validate_capture_provenance(self.saved, self.source, self.data, self.verifier), "abc123")

    def test_rejects_changed_reference_scene_builder(self):
        changed = dict(self.verifier, **{"verify_reference_understory.py": "changed-scene-builder"})
        with self.assertRaisesRegex(ValueError, "reference verifier changed"):
            validate_capture_provenance(self.saved, self.source, self.data, changed)

    def test_rejects_legacy_provenance_without_reference_hashes(self):
        legacy = dict(self.saved)
        del legacy["verifier_sha256"]
        with self.assertRaisesRegex(ValueError, "reference verifier changed"):
            validate_capture_provenance(legacy, self.source, self.data, self.verifier)

    def test_rejects_changed_nova_sources_or_capture_files(self):
        with self.assertRaisesRegex(ValueError, "Nova sources or linear captures changed"):
            validate_capture_provenance(self.saved, "changed", self.data, self.verifier)
        with self.assertRaisesRegex(ValueError, "Nova sources or linear captures changed"):
            validate_capture_provenance(self.saved, self.source, {**self.data, "outdoor-rig.json": "other"}, self.verifier)

    def test_rejects_missing_base_commit(self):
        missing = dict(self.saved, base_commit="")
        with self.assertRaisesRegex(ValueError, "base commit"):
            validate_capture_provenance(missing, self.source, self.data, self.verifier)


if __name__ == "__main__":
    unittest.main()
