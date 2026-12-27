from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import subprocess
import os
import tempfile
import unittest
from unittest.mock import patch

from . import cli, cmd_build, cmd_fetch, cmd_workspace, release
from .cmd_new import instantiate


class WorkspaceTests(unittest.TestCase):
    def test_blank_project_uses_relative_runtime_path(self):
        with tempfile.TemporaryDirectory() as root:
            runtime = Path(root) / "nova"
            runtime.mkdir()
            (runtime / "ENGINE-GUIDE.md").write_text("canonical guide", encoding="utf-8")
            project = Path(root) / "project"
            instantiate("blank", project, paired=True, engine=Path("../nova"))
            config = (project / "tsconfig.json").read_text(encoding="utf-8")
            self.assertIn("../nova/engine/tsconfig.base.json", config)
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
            def unexpected_build(config):
                self.fail(f'SDK tried to compile {config}')
            copy_snapshot(root, root / 'out', missing_build=unexpected_build)
            self.assertFalse((root / 'out/scratch').exists())
            (root / 'VERSION').write_bytes(b'1.2.3\n')
            with self.assertRaisesRegex(ValueError, 'mismatch'):
                copy_snapshot(root, root / 'next', missing_build=unexpected_build)

    def test_preserve_requirements_and_rollback_publish_on_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'work'
            stage = Path(tmp) / 'stage'
            target.mkdir()
            stage.mkdir()
            request = target / '需求.md'
            request.write_bytes(b'original')
            (stage / 'nova').mkdir()
            with self.assertRaises(FileNotFoundError):
                cmd_workspace.publish_into(stage, target)
            self.assertEqual(list(target.iterdir()), [request])
            self.assertEqual(request.read_bytes(), b'original')
            for name in cmd_workspace.OWNED[1:]:
                (stage / name).touch()
            cmd_workspace.publish_into(stage, target)
            self.assertEqual(request.read_bytes(), b'original')
            with self.assertRaisesRegex(ValueError, 'nova, project, workspace.json'):
                cmd_workspace.destination(target)

    def test_paired_guide_and_conditional_advice(self):
        from . import onboarding
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root/'project').mkdir()
            (root/'nova').mkdir()
            (root/'nova/VERSION').write_text('test')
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
            hint = onboarding.gpu_limit('NV-GPU-0007 dispatch: parameter block is 144 bytes, limit 128 bytes (16 bytes over).')
            self.assertEqual((hint['actual_bytes'], hint['limit_bytes']), (144,128))
            self.assertTrue(hint['candidate_lines'])
            self.assertEqual(hint['operation'], 'dispatch')
            self.assertIn('MaxGpuParamBytes', hint['lookup_args'])
            for msg in ("demo.slang main b0 P (field 'b' at byte 128, 16 bytes): parameter block is 144 bytes, limit 128 bytes",
                        "b0 'P' needs 144 bytes, limit 128 bytes"):
                result = onboarding.gpu_limit('NV-GPU-0007 ' + msg)
                self.assertEqual((result['actual_bytes'], result['limit_bytes']), (144, 128))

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
            with patch.object(Path, 'rename') as rename, self.assertRaises(FileExistsError):
                cmd_workspace.publish(stage, target)
            rename.assert_not_called()

    @unittest.skipUnless(os.name == 'nt', 'Windows sharing rules')
    def test_open_descendant_blocks_rename_but_publishes_verified_bytes(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(cmd_fetch.time, 'sleep'):
            root = Path(temp).resolve()
            target = root / 'published'
            with cmd_fetch.staging(root) as stage:
                busy = stage / 'runtime/bin/held.exe'
                busy.parent.mkdir(parents=True)
                busy.write_bytes(b'held open')
                (stage / 'other').touch()
                with busy.open('rb') as stream:
                    with self.assertRaises(PermissionError):
                        stage.rename(target)
                    cmd_workspace.publish_into(stage, target)
                    self.assertEqual((target / 'runtime/bin/held.exe').read_bytes(), stream.read())
                    self.assertTrue((target / 'other').is_file())
            self.assertFalse(stage.exists())

    def test_persistent_lock_and_failed_copy_roll_back_only_owned_entries(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(cmd_fetch.time, 'sleep'):
            stage, target = (Path(temp).resolve() / name for name in ('stage', 'target'))
            (stage / 'nova').mkdir(parents=True)
            (stage / 'project').mkdir()
            busy = stage / 'project/file'
            busy.write_bytes(b'data')
            target.mkdir()
            request = target / 'request'
            request.write_bytes(b'original')
            rename = Path.rename
            def locked(path, dest):
                if path in (busy, busy.parent):
                    error = PermissionError('busy')
                    error.winerror = 32
                    raise error
                return rename(path, dest)
            with patch.object(Path, 'rename', locked), patch.object(cmd_fetch, '_sha256', side_effect=['x', 'y']):
                with self.assertRaisesRegex(ValueError, 'copy mismatch'):
                    cmd_workspace.publish_into(stage, target)
            self.assertEqual(list(target.iterdir()), [request])
            self.assertEqual(request.read_bytes(), b'original')
            self.assertTrue((stage / 'nova').is_dir())
            self.assertEqual(busy.read_bytes(), b'data')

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
            for name in ('nova/third_party/src/jolt/Build/中文 file.cpp', 'nova/build/native/dev/bin/nova.exe',
                         'nova/third_party/src/nrd/a', 'nova/build/dependencies/x', 'nova/runtime/dev/bin/nova.exe', 'nova/third_party/vendor/sdk.zip', 'project/main.ts'):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b'text\r\n' if name.endswith('.cpp') else b'raw\0bytes\r\n')
            (root/'.gitignore').write_bytes(b'*.cpp\n')
            (root/'.gitattributes').write_bytes(b'* -text\n')
            self.assertEqual(len(cmd_workspace.baseline(root)),40)
            names = cmd_workspace.git(root,'ls-files','-z').strip('\0').split('\0')
            self.assertEqual(names, sorted(['.gitattributes','.gitignore','project/main.ts','nova/third_party/src/jolt/Build/中文 file.cpp','nova/third_party/src/nrd/a']))
            self.assertEqual(cmd_workspace.git(root,'diff','--name-only','HEAD'), '')
            self.assertFalse((root/'.git/objects/info/alternates').exists())
            self.assertIn('i/crlf', cmd_workspace.git(root,'ls-files','--eol','*.cpp'))

    def test_migration_preserves_third_party_edits_and_deletions_and_reports_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            old, new = (Path(tmp).resolve() / n for n in ('old', 'new'))
            for path in (old, new):
                (path / 'nova/third_party/x').mkdir(parents=True)
                (path / 'nova/third_party/x/a.c').write_bytes(b'base')
                (path / 'nova/other').touch()
            base = cmd_workspace.baseline(old)
            src = old / 'nova/third_party/x/a.c'
            src.write_bytes(b'author')
            (old / 'nova/other').unlink()
            self.assertEqual(cmd_workspace.port(old,base,new)['conflicts'], [])
            self.assertFalse((new / 'nova/other').exists())
            dest = new / 'nova/third_party/x/a.c'
            self.assertEqual(dest.read_bytes(), b'author')
            dest.write_bytes(b'engine')
            self.assertEqual(cmd_workspace.port(old,base,new)['conflicts'], ['nova/third_party/x/a.c'])
            self.assertEqual(src.read_bytes(), b'author')
            self.assertEqual(dest.read_bytes(), b'engine')


class WorkspaceBuilds(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / 'source'
        self.target = self.root.parent / 'work'
        self.dev = self.root / 'build/native/dev' / release.ORIGIN
        self.dev.parent.mkdir(parents=True)
        self.dev.touch()
        (self.root / 'VERSION').write_bytes(b'1.2.3')
        (self.root / 'ENGINE-GUIDE.md').write_bytes(b'guide')
        (self.root / 'sdk').mkdir()
        (self.root / release.GAME_RULES).write_bytes(b'game')
        (self.root / 'AGENTS.md').write_bytes(b'maintenance')
        self.checked = []

        def inspect(root, config):
            self.checked.append(config)
            if not (release.runtime_dir(root, config) / release.ORIGIN).exists():
                return dict(complete=False, errors=['missing'], rebuild_blockers=[])
            return dict(ok=True, complete=True, config=config, origin_sha256='x', version='1.2.3',
                        links={'nova': dict(git_head='base', git_dirty=False)}, artifacts={},
                        input_sha256='src', exe_sha256='exe', errors=[])

        def build(config, *, root):
            self.assertEqual((config, root), ('shipping', self.root))
            receipt = release.runtime_dir(root, config) / release.ORIGIN
            receipt.parent.mkdir(parents=True)
            receipt.touch()
            return 0, dict(config=config, warnings=0, seconds=2)

        self.enterContext(patch.object(cmd_workspace, 'REPO', self.root))
        self.clean = self.enterContext(patch.object(release, 'clean_commit', return_value='base'))
        self.build = self.enterContext(patch.object(cmd_build, 'build', side_effect=build))
        self.enterContext(patch.object(release, 'inputs', return_value=[]))
        self.enterContext(patch.object(release, 'inspect_build', side_effect=inspect))
        self.enterContext(patch.object(cmd_workspace, 'inspect_build', side_effect=inspect))
        self.enterContext(patch.object(cmd_workspace, 'restore'))
        self.enterContext(patch.object(cmd_workspace, 'check_runtime', return_value={}))
        tree = ''.join(f'100644 blob a\t{name}\0' for name in ('VERSION', 'ENGINE-GUIDE.md', 'AGENTS.md', release.GAME_RULES,
                                                          '.github/assets/nova.svg', '.github/assets/social.png',
                                                          '.github/ISSUE_TEMPLATE/bug.yml'))
        self.enterContext(patch.object(cmd_workspace, 'git', return_value=tree))
        self.enterContext(patch.object(cmd_workspace, 'baseline', side_effect=lambda stage: (stage / '.git').mkdir()))

    def test_game_rules_replace_maintenance_and_follow_workspace_root(self):
        self.invoke()
        self.assertEqual((self.target / 'AGENTS.md').read_bytes(), b'game')
        self.assertFalse((self.target / 'nova/AGENTS.md').exists())
        self.assertFalse((self.target / 'nova/ENGINE-GUIDE.md').exists())
        self.assertEqual((self.target / 'project/ENGINE-GUIDE.md').read_bytes(), b'guide')
        self.assertFalse((self.target / 'project/AGENTS.md').exists())
        self.assertFalse((self.target / 'nova/sdk/AGENTS.md').exists())
        files = json.loads((self.target / 'nova/SDK.json').read_bytes())['files']
        self.assertEqual(files['AGENTS.md'], release.file_digest(self.target / 'AGENTS.md'))
        self.assertFalse(any(name.startswith('.github/') for name in files))
        self.assertFalse((self.target / 'nova/.github').exists())

    def invoke(self, *options, expected=0):
        with redirect_stdout(StringIO()) as out:
            code = cli.main(['new', '--workspace', str(self.target), *options])
        result = json.loads(out.getvalue())
        self.assertEqual(code, expected, result)
        if expected:
            self.assertFalse(self.target.exists())
        return result

    def test_dev_only_builds_shipping_once_then_rechecks_both_exports(self):
        result = self.invoke()
        self.assertEqual(result['auto_builds'], [dict(config='shipping', warnings=0, seconds=2)])
        self.assertEqual(self.checked, ['dev', 'shipping', 'shipping', 'dev', 'shipping'])
        self.target = self.root.parent / 'second'
        self.assertEqual(self.invoke()['auto_builds'], [])
        self.build.assert_called_once_with('shipping', root=self.root)

    def test_no_build_on_preview_opt_out_dirty_checkout_or_missing_dev(self):
        for flag in ('--preview', '--no-build'):
            self.assertEqual(self.invoke(flag, expected=1)['build_args'], ['build', '--config', 'shipping'])
        self.dev.unlink()
        self.assertEqual(self.invoke(expected=1)['build_args'], ['build', '--config', 'dev'])
        self.dev.touch()
        self.clean.side_effect = ValueError('dirty')
        self.assertEqual(self.invoke(expected=1)['message'], 'dirty')
        self.build.assert_not_called()

    def test_failed_warned_or_unverified_build_never_publishes(self):
        self.build.side_effect = [(4, dict(error='kit')), (0, dict(warnings=1)), (0, dict(warnings=0))]
        self.assertEqual(self.invoke(expected=4)['build']['error'], 'kit')
        self.assertEqual(self.invoke(expected=2)['build']['warnings'], 1)
        self.assertIn('verified links', self.invoke(expected=1)['message'])


class CheckoutHooks(unittest.TestCase):
    def test_hook_query_is_read_only_and_respects_custom_configuration(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        build = self.enterContext(patch.object(cmd_build, 'build'))
        hook = self.root / '.githooks/pre-commit'
        hook.parent.mkdir()
        hook.write_bytes(b'#!/bin/sh\nexit 0\n')
        cmd_workspace.git(self.root, 'init', '-q')
        config = self.root / '.git/config'
        before = config.read_bytes()
        with patch.object(cmd_build, 'REPO', self.root), redirect_stdout(StringIO()) as out:
            self.assertEqual(cli.main(['build', '--hooks']), 0)
        build.assert_not_called()
        self.assertEqual(before, config.read_bytes())
        hooks = json.loads(out.getvalue())['hooks']
        self.assertEqual(hooks['state'], 'unset')
        subprocess.run(hooks['enable_git_args'], check=True, env=cmd_workspace.git_env())
        configured = cmd_build.hook_status(self.root)
        self.assertEqual(configured['state'], 'configured')
        subprocess.run(configured['unset_git_args'], check=True, env=cmd_workspace.git_env())
        cmd_workspace.git(self.root, 'config', '--local', 'core.hooksPath', 'custom')
        self.assertEqual(cmd_build.hook_status(self.root)['state'], 'custom')
        self.assertEqual(cmd_workspace.git(self.root, 'config', '--local', '--get', 'core.hooksPath'), 'custom')
