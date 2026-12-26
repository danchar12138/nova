from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

from . import cmd_workspace
from .cmd_new import instantiate


class WorkspaceTests(unittest.TestCase):
    def test_blank_project_uses_relative_runtime_path(self):
        with tempfile.TemporaryDirectory() as root:
            runtime = Path(root) / "runtime"
            runtime.mkdir()
            (runtime / "ENGINE-GUIDE.md").write_text("canonical guide", encoding="utf-8")
            project = Path(root) / "project"
            instantiate("blank", project, engine=Path("../runtime"))
            config = (project / "tsconfig.json").read_text(encoding="utf-8")
            self.assertIn("../runtime/lib/tsconfig.base.json", config)
            self.assertEqual({p.name for p in project.iterdir()}, {"nova.json", "tsconfig.json", "src", "ENGINE-GUIDE.md"})
            self.assertEqual((project / "ENGINE-GUIDE.md").read_text(encoding="utf-8"), "canonical guide")

    def test_committed_snapshot_excludes_index_worktree_and_untracked_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'clean'
            root.mkdir()
            git = cmd_workspace.git
            git(root,'init','-q')
            file = root / 'part.ts'
            file.write_text('committed')
            git(root,'add','part.ts')
            git(root,'-c','user.name=probe','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','test')
            head = git(root,'rev-parse','HEAD')
            file.write_text('staged')
            git(root,'add','part.ts')
            file.write_text('working')
            (root / 'untracked.ts').touch()
            out = Path(tmp) / '中文 path'
            cmd_workspace.export(root, head, out)
            self.assertEqual([p.name for p in out.iterdir()], ['part.ts'])
            self.assertEqual((out / 'part.ts').read_text(), 'committed')
            self.assertEqual(file.read_text(), 'working')

    def test_preserve_requirements_and_rollback_publish_on_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'work'
            stage = Path(tmp) / 'stage'
            target.mkdir()
            stage.mkdir()
            request = target / '需求.md'
            request.write_bytes(b'original')
            (stage / 'runtime').mkdir()
            with self.assertRaises(FileNotFoundError):
                cmd_workspace.publish_into(stage, target)
            self.assertEqual(list(target.iterdir()), [request])
            self.assertEqual(request.read_bytes(), b'original')
            for name in cmd_workspace.OWNED[1:]:
                (stage / name).touch()
            cmd_workspace.publish_into(stage, target)
            self.assertEqual(request.read_bytes(), b'original')
            with self.assertRaisesRegex(ValueError, 'runtime, project, workspace.json'):
                cmd_workspace.destination(target)

    def test_paired_guide_and_conditional_advice(self):
        from . import onboarding
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root/'project').mkdir()
            (root/'runtime').mkdir()
            (root/'runtime/VERSION').write_text('test')
            (root/'需求.md').write_text('第三人称相机靠墙会穿墙', encoding='utf8')
            (root/'task.md').write_text('extra')
            with patch.dict(os.environ, NOVA_HINTS=''):
                first = onboarding.introduction(root,initial=False)
                self.assertEqual(first['hints'][0]['try_args'], ['api','Physics.limitCamera'])
                self.assertIn('selection',first['task'])
                self.assertNotIn('hints',onboarding.introduction(root,initial=False))
                (root/'需求.md').write_text('多个机位截图', encoding='utf8')
                self.assertEqual(onboarding.introduction(root,initial=False)['hints'][0]['try_args'][0], 'shots')
            with patch.dict(os.environ,NOVA_HINTS='off'):
                self.assertNotIn('task',onboarding.introduction(root))
            self.assertIsNone(onboarding.gpu_limit('NV-GPU-0007: texture width'))
            hint = onboarding.gpu_limit('NV-GPU-0007 dispatch: the parameter block is 144 bytes, the limit is 128')
            self.assertEqual((hint['actual_bytes'], hint['limit_bytes']), (144,128))
            self.assertTrue(hint['candidate_lines'])

    def test_publication_retries_short_windows_lock_but_never_replaces_a_target(self):
        locked = PermissionError('busy')
        locked.winerror = 5
        with tempfile.TemporaryDirectory() as temp, patch.object(cmd_workspace.time, 'sleep') as wait:
            stage, target = Path(temp) / 'stage', Path(temp) / 'target'
            with patch.object(Path, 'rename', side_effect=[locked, None]) as rename:
                cmd_workspace.publish(stage, target)
                self.assertEqual(rename.call_count, 2)
                wait.assert_called_once()
            target.mkdir()
            with patch.object(Path, 'rename', side_effect=locked) as rename, self.assertRaises(PermissionError):
                cmd_workspace.publish(stage, target)
            rename.assert_called_once()

    def test_destination_rejects_existing_and_source_tree_paths(self):
        with tempfile.TemporaryDirectory() as root:
            existing = Path(root) / "existing"
            existing.mkdir()
            (existing / "project").mkdir()
            with patch.object(cmd_workspace, "REPO", Path(root) / "nova"):
                with self.assertRaises(ValueError):
                    cmd_workspace.destination(existing)
                with self.assertRaises(ValueError):
                    cmd_workspace.destination(Path(root) / "nova" / "workspace")
