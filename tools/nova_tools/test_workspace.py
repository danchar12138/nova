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

    def test_snapshot_without_git_verifies_bytes_and_never_copies_extras(self):
        from .release import copy_snapshot, document, _digest, file_digest
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'VERSION').write_bytes(b'1.2.3')
            (root / 'scratch').touch()
            data = dict(schema=1, version='1.2.3', platform='Windows-x64', files={'VERSION':file_digest(root / 'VERSION')})
            data['snapshot'] = _digest(data)
            (root / 'SDK.json').write_bytes(document(data))
            copy_snapshot(root, root / 'out')
            self.assertFalse((root / 'out/scratch').exists())
            (root / 'VERSION').write_bytes(b'1.2.3\n')
            with self.assertRaisesRegex(ValueError, 'mismatch'):
                copy_snapshot(root, root / 'next')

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

    def test_independent_pack_keeps_ignored_source_and_excludes_rebuild_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            for name in ('runtime/third_party/jolt/Build/中文 file.cpp', 'runtime/build/dev/bin/nova.exe',
                         'runtime/third_party/nrd/a', 'runtime/third_party/_downloads/x', 'runtime/base/dev/bin/nova.exe', 'runtime/third_party/vendor/sdk.zip', 'project/main.ts'):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b'text\r\n' if name.endswith('.cpp') else b'raw\0bytes\r\n')
            (root/'.gitignore').write_bytes(b'*.cpp\n')
            (root/'.gitattributes').write_bytes(b'* -text\n')
            self.assertEqual(len(cmd_workspace.baseline(root)),40)
            names = cmd_workspace.git(root,'ls-files','-z').strip('\0').split('\0')
            self.assertEqual(names, ['.gitattributes','.gitignore','project/main.ts','runtime/third_party/jolt/Build/中文 file.cpp','runtime/third_party/nrd/a'])
            self.assertEqual(cmd_workspace.git(root,'diff','--name-only','HEAD'), '')
            self.assertFalse((root/'.git/objects/info/alternates').exists())
            self.assertIn('i/crlf', cmd_workspace.git(root,'ls-files','--eol','*.cpp'))

    def test_migration_preserves_third_party_edits_and_deletions_and_reports_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            old, new = (Path(tmp).resolve() / n for n in ('old', 'new'))
            for path in (old, new):
                (path / 'runtime/third_party/x').mkdir(parents=True)
                (path / 'runtime/third_party/x/a.c').write_bytes(b'base')
                (path / 'runtime/other').touch()
            base = cmd_workspace.baseline(old)
            src = old / 'runtime/third_party/x/a.c'
            src.write_bytes(b'author')
            (old / 'runtime/other').unlink()
            self.assertEqual(cmd_workspace.port(old,base,new)['conflicts'], [])
            self.assertFalse((new / 'runtime/other').exists())
            dest = new / 'runtime/third_party/x/a.c'
            self.assertEqual(dest.read_bytes(), b'author')
            dest.write_bytes(b'engine')
            self.assertEqual(cmd_workspace.port(old,base,new)['conflicts'], ['runtime/third_party/x/a.c'])
            self.assertEqual(src.read_bytes(), b'author')
            self.assertEqual(dest.read_bytes(), b'engine')
