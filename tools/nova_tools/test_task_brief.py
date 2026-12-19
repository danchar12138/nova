"""CPU regressions for neutral intent, explicit guidance and authored capture plans."""
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from io import StringIO
import json
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

from . import cmd_brief, cmd_look, cmd_new, cmd_shots
from .cmd_new import instantiate
from .cmd_review import Review
from .cmd_shots import UsageError, validate_plan
from .look_brief import compile_brief, validate
from .visual_review import brief_findings


def invoke(module, *args):
    out, err = StringIO(), StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = module.main(SimpleNamespace(rest=[str(a) for a in args]))
    return code, json.loads(out.getvalue().splitlines()[-1]), err.getvalue()


def save(path, data):
    path.write_bytes((json.dumps(data, ensure_ascii=False) + "\n").encode("utf-8"))


class TaskBriefTests(unittest.TestCase):
    def test_default_project_has_no_scene_and_does_not_silently_accept_old_templates(self):
        with tempfile.TemporaryDirectory(prefix="nova-open-") as temp:
            project = Path(temp) / "my game"
            for seed in ("3d", "fps", "third-person", "2d", "sim"):
                self.assertEqual(invoke(cmd_new, seed, project)[0], 5)
                self.assertFalse(project.exists())
            code, result, _ = invoke(cmd_new, project)
            self.assertEqual(code, 0)
            self.assertEqual(result["template"], "blank")
            self.assertNotIn("render", json.loads((project / "nova.json").read_text()))
            self.assertFalse((project / "shots.json").exists())
            self.assertEqual(invoke(cmd_new, project)[0], 1)

    def test_arbitrary_requests_preserved_without_catalog(self):
        for request in ("A playable impossible four-dimensional orchestra", "可自由驾驶的轨道空间站", "森林游戏"):
            with self.subTest(request=request), patch("nova_tools.look_brief.catalog", side_effect=AssertionError("domain catalog must be opt-in")):
                brief = compile_brief(request)
                self.assertEqual(validate(brief), [])
                self.assertEqual(brief["request"], request)
                self.assertEqual(brief["requirements"], [{"id": "user-request", "text": request, "origin": "user"}])
                for key in ("assumptions", "capabilities", "evidence", "shots", "assets", "references"):
                    self.assertEqual(brief[key], [])
                for key in ("geography", "palette", "lighting", "domains", "layers", "art_direction"):
                    self.assertNotIn(key, brief)
                self.assertEqual(brief["performance"], {})

    def test_explicit_guidance_retains_legacy_validation(self):
        brief = compile_brief("a forest", guidance="domains")
        self.assertEqual(brief["version"], 1)
        self.assertEqual(validate(brief), [])
        brief["shots"] = brief["shots"][:1]
        self.assertTrue(validate(brief))

    def test_explicit_domain_is_opt_in(self):
        brief = compile_brief("an orbital habitat", ["indoor"])
        self.assertEqual(brief["version"], 1)
        self.assertEqual(brief["domains"], ["indoor"])
        self.assertEqual(validate(brief), [])

    def test_guided_unknown_domain_still_rejected(self):
        with self.assertRaises(UsageError):
            compile_brief("a quantum orchestra", guidance="domains")

    def test_model_assumptions_do_not_become_user_requirements(self):
        brief = compile_brief("an orchestra")
        brief["assumptions"] = [{"id": "controls", "text": "Use keyboard control", "reason": "editable initial implementation choice"}]
        brief["extensions"] = {"my_model_protocol": {"any": [1, 2, 3]}}
        self.assertEqual(validate(brief), [])
        brief["requirements"].append({"id": "invented", "text": "60 FPS and blue palette", "origin": "user"})
        self.assertTrue(any("verbatim" in error for error in validate(brief)))

    def test_full_request_cannot_be_silently_dropped(self):
        brief = compile_brief("an orchestra with a save system")
        brief["requirements"][0]["text"] = "an orchestra"
        self.assertTrue(any("complete original request" in error for error in validate(brief)))

    def test_capabilities_need_links_and_not_a_pass_badge(self):
        brief = compile_brief("a game")
        brief["capabilities"] = [{"id": "transport", "status": "available"}]
        self.assertTrue(validate(brief))
        brief["evidence"] = [{"id": "probe", "kind": "runtime-probe", "source": "local-report.json", "status": "observed"}]
        brief["capabilities"][0]["evidence"] = ["probe"]
        self.assertEqual(validate(brief), [])
        brief["evidence"][0]["status"] = "passed"
        self.assertTrue(validate(brief))

    def test_unknown_capability_is_valid_without_evidence(self):
        brief = compile_brief("a game")
        brief["capabilities"] = [{"id": "unimplemented-extension", "status": "unknown"}]
        self.assertEqual(validate(brief), [])

    def test_malformed_sections_return_errors(self):
        base = compile_brief("a game")
        for key in ("requirements", "assumptions", "evidence", "capabilities", "shots", "assets", "references", "extensions", "performance"):
            for value in (None, 42, "bad"):
                brief = deepcopy(base)
                brief[key] = value
                self.assertTrue(validate(brief), (key, value))
        brief = deepcopy(base)
        brief["evidence"] = [{"id": []}]
        self.assertTrue(validate(brief))

    def test_explicit_performance_target_is_optional_but_finite(self):
        brief = compile_brief("a game")
        for target in (None, 24, 0.5, 2000):
            brief["performance"]["target_fps"] = target
            self.assertEqual(validate(brief), [])
        for target in (0, -1, True, float("nan"), float("inf")):
            brief["performance"]["target_fps"] = target
            self.assertTrue(validate(brief))

    def test_custom_shot_role_and_empty_capture_plan(self):
        shot = {"id": "probe", "view": "orbit", "role": "interaction-inspection", "frame": 2}
        brief = compile_brief("a game")
        self.assertEqual(validate(brief), [])
        with self.assertRaises(UsageError):
            validate_plan(brief)
        brief["shots"] = [shot]
        self.assertEqual(validate_plan(brief), [shot])
        self.assertEqual(validate(brief), [])
        with self.assertRaises(UsageError):
            validate_plan({"version": 1, "shots": [shot]})
        with self.assertRaises(UsageError):
            validate_plan({"version": True, "shots": [shot]})

    def test_duplicate_shot_ids_rejected(self):
        shot = {"id": "probe", "view": "free", "role": "inspection"}
        with self.assertRaises(UsageError):
            validate_plan({"version": 2, "shots": [shot, shot]})

    def test_cli_generates_checks_and_preserves_unicode(self):
        with tempfile.TemporaryDirectory(prefix="nova-task-") as temp:
            project = Path(temp)
            save(project / "nova.json", {})
            source = project / "request.txt"
            source.write_bytes("可游玩的太空音乐站，保留自由拓展".encode("utf-8"))
            rc, result, _ = invoke(cmd_brief, project, "--input-file", source)
            self.assertEqual(rc, 0, result)
            self.assertEqual(result["version"], 2)
            self.assertEqual(json.loads((project / "brief.json").read_text(encoding="utf-8"))["request"], source.read_text(encoding="utf-8"))
            self.assertNotIn(b"\r", (project / "brief.json").read_bytes())
            before = (project / "brief.json").read_bytes()
            self.assertEqual(invoke(cmd_brief, project, "--check")[0], 0)
            self.assertEqual((project / "brief.json").read_bytes(), before)
            self.assertEqual(invoke(cmd_brief, project, "another request")[0], 5)
            self.assertEqual(invoke(cmd_brief, project, "--check", "--guidance", "domains")[0], 5)

    def test_reference_is_only_recorded_when_explicit(self):
        with tempfile.TemporaryDirectory(prefix="nova-reference-") as temp:
            project = Path(temp)
            save(project / "nova.json", {})
            rc, result, _ = invoke(cmd_brief, project, "an orchestra", "--reference", "project-owned-source")
            self.assertEqual(rc, 0, result)
            brief = json.loads((project / "brief.json").read_text(encoding="utf-8"))
            self.assertEqual(brief["references"], [{"id": "user-reference", "source": "project-owned-source", "status": "unverified"}])
            self.assertEqual(brief["evidence"], [])

    def test_neutral_brief_has_no_mandatory_scene_layers_in_review(self):
        with tempfile.TemporaryDirectory(prefix="nova-review-") as temp:
            project = Path(temp)
            save(project / "brief.json", compile_brief("an orchestra"))
            review = Review()
            result = brief_findings(project, review)
            self.assertEqual(result, {"valid": True, "scene_requirements": [], "requires_locked_exposure": False})
            from .visual_review import runtime_findings
            runtime_findings(review, {}, True, result)
            self.assertEqual(review.findings, [])

    def test_look_accepts_no_palette_for_open_brief(self):
        with tempfile.TemporaryDirectory(prefix="nova-measure-") as temp:
            folder = Path(temp)
            image = folder / "capture.png"
            Image.new("RGB", (128, 96), (120, 130, 140)).save(image)
            save(folder / "brief.json", compile_brief("an orchestra"))
            rc, result, err = invoke(cmd_look, image, "--brief", folder / "brief.json", "--out", folder / "look.json")
            self.assertEqual(rc, 0, (result, err))
            save(folder / "brief.json", {"palette": []})
            self.assertEqual(invoke(cmd_look, image, "--brief", folder / "brief.json")[0], 5)

    def test_capture_manifest_keeps_v2_protocol(self):
        with tempfile.TemporaryDirectory(prefix="nova-capture-") as temp:
            project = Path(temp)
            save(project / "nova.json", {})
            save(project / "shots.json", {"version": 2, "shots": [{"id": "probe", "view": "custom", "role": "inspection"}]})
            raw = project / "raw.png"
            Image.new("RGB", (960, 540)).save(raw)
            with patch.object(cmd_shots, "exe_path", return_value=Path(sys.executable)), patch.object(cmd_shots, "run_engine", return_value=(0, {"shots": [str(raw)]}, "")):
                rc, result, err = invoke(cmd_shots, project)
            self.assertEqual(rc, 0, (result, err))
            manifest = json.loads(Path(result["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(manifest["version"], 2)
            self.assertEqual(manifest["shots"][0]["role"], "inspection")
            rc, measured, err = invoke(cmd_look, result["manifest"], "--out", project / "look.json")
            self.assertEqual(rc, 0, (measured, err))
            self.assertNotIn(b"\r", Path(result["manifest"]).read_bytes())

    def test_blank_template_does_not_prescribe_visual_result(self):
        with tempfile.TemporaryDirectory(prefix="nova-blank-") as temp:
            target = Path(temp) / "project"
            files = instantiate("blank", target)
            self.assertFalse(any(Path(f).suffix.lower() in (".png", ".jpg", ".jpeg", ".exr", ".webp") for f in files))
            guide = (target / "AGENTS.md").read_text(encoding="utf-8")
            self.assertIn("开放创作", guide)
            self.assertNotIn("按 L0–L9 构建内容", guide)


if __name__ == "__main__":
    unittest.main()
