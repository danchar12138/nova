"""Package destinations must not destroy source or unrelated files."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from . import cmd_package as pkg

class PackageDestinationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.project = self.root / "project"
        (self.project / "src").mkdir(parents=True)
        (self.project / "nova.json").write_text('{"name":"Game"}', encoding="utf8")
        (self.project / "src/main.ts").write_text("export {};", encoding="utf8")

    def reject(self, out, name="Game"):
        opts = pkg.parse([str(self.project), "--out", str(out), "--name", name])
        with patch.object(pkg, "bundle", side_effect=RuntimeError("TOO LATE")) as bundle:
            with self.assertRaises(ValueError):
                pkg.package(opts)
            bundle.assert_not_called()
        self.assertTrue((self.project / "src/main.ts").is_file())

    def test_ancestors_and_source_are_rejected_before_build(self):
        for out in [self.project, self.root, self.project / "src", self.project / ".nova/package-stage"]:
            with self.subTest(out=out): self.reject(out)

    def test_names_cannot_escape_or_form_windows_devices(self):
        for name in ["../escape", "CON", "nul.txt", "game.", "game ", "x:y", "a/b", "a\\b", "", ".."]:
            with self.subTest(name=name): self.reject(self.root / "game", name)

    def test_unrelated_existing_directory_survives(self):
        out = self.root / "other"
        out.mkdir()
        sentinel = out / "private.txt"
        sentinel.write_text("keep", encoding="utf8")
        self.reject(out)
        self.assertEqual(sentinel.read_text(), "keep")

    def test_output_subtree_is_never_repackaged(self):
        out = self.project / "dist"
        out.mkdir()
        (out / "old.exe").write_bytes(b"old")
        self.assertNotIn("dist/old.exe", pkg.project_files(self.project, [], exclude=(out,)))

    def test_linked_destination_is_not_followed(self):
        target = self.root / "target"
        target.mkdir()
        link = self.root / "linked"
        try: link.symlink_to(target, target_is_directory=True)
        except OSError as exc: self.skipTest(str(exc))
        self.reject(link)

    def test_empty_and_existing_package_destinations_are_valid(self):
        out = self.root / "game"
        opts = pkg.parse([str(self.project), "--out", str(out)])
        self.assertEqual(pkg.destination(opts, {"name": "Game"}), (out, "Game"))
        out.mkdir()
        self.assertEqual(pkg.destination(opts, {"name": "Game"}), (out, "Game"))
        (out / "data").mkdir()
        (out / "data/game.pak").write_bytes(b"NPK1existing package")
        (out / "Game.exe").touch()
        self.assertEqual(pkg.destination(opts, {"name": "Game"}), (out, "Game"))
        (out / "data/game.pak").write_bytes(b"invalid")
        self.reject(out)

    def test_failed_receipt_publish_restores_package_symbols_and_previous_result(self):
        out, candidate = self.root / 'release', self.root / 'candidate'
        symbols, report = self.root / 'old.pdb', self.root / 'old.json'
        pdb, receipt = self.root / 'new.pdb', self.root / 'new.json'
        for folder, debug, meta, contents in [(out, symbols, report, b'old'), (candidate, pdb, receipt, b'new')]:
            folder.mkdir()
            for path in [folder / 'game.exe', debug, meta]:
                path.write_bytes(contents)
        rename = Path.rename

        def fail_last(path, target):
            if path == receipt:
                raise PermissionError('locked')
            return rename(path, target)

        with patch.object(Path, 'rename', fail_last), self.assertRaises(PermissionError):
            pkg.publish_package(candidate, out, pdb, symbols, receipt, report)
        for path in [out / 'game.exe', symbols, report]:
            self.assertEqual(path.read_bytes(), b'old')
        for path in [candidate / 'game.exe', pdb, receipt]:
            self.assertEqual(path.read_bytes(), b'new')

    @unittest.skipUnless((pkg.REPO / 'build/native/dev/bin/nova.exe').is_file() and
                         (pkg.REPO / 'build/dependencies/esbuild/package/esbuild.exe').is_file(),
                         'build Nova and fetch esbuild first')
    def test_recording_prepares_plain_material_without_changing_submitted_shader(self):
        source = self.project / 'src/main.ts'
        source.write_text("""import {Scene,Renderer,Mesh,PlaneGeometry,HairMaterial,SkinMaterial,Color,
            PerspectiveCamera,renderConfig,onFrame} from 'nova';
            const r=new Renderer({width:32,height:32,present:false,upscaler:'off'});
            r.mode='raster'; r.antialiasing='none'; r.gi.enabled=r.ao.enabled=r.caustics.enabled=r.rayTracedReflections=false;
            const scene=new Scene(),camera=new PerspectiveCamera(60,1,.01,20),baseColor=new Color(.2,.4,.6);
            camera.position.z=3; scene.add(new Mesh(new PlaneGeometry(),new HairMaterial({baseColor})),
                new Mesh(new PlaneGeometry(),new SkinMaterial({baseColor,subsurfaceColor:baseColor})));
            onFrame(()=>{ r.render(scene,camera); const snapshot=r.graphicsSnapshot();
                console.info('recording-check '+JSON.stringify([renderConfig.packageRecording,snapshot.resolveDefines,snapshot.resolvePrepared])); });
        """, encoding='utf8')
        for recording in (False, True):
            folder = self.root / str(recording)
            env = dict(os.environ, NOVA_RECORD_BAKES=str(folder/'bakes.txt') if recording else '')
            rc, _, stdout, err = pkg.run_exe(pkg.REPO/'build/native/dev/bin/nova.exe', ['run', str(self.project),
                'headless=1','ctl=0','hot=0','frames=1','res=32x32',f'run-dir={folder}'], env=env)
            self.assertEqual(rc, 0, err[-1500:])
            result = next(line.split('recording-check ',1)[1] for line in (stdout+err).splitlines() if 'recording-check ' in line)
            active, submitted, prepared = json.loads(result)
            self.assertEqual(active, recording)
            self.assertNotIn('NOVA_NO_HAIR', submitted)
            self.assertNotIn('NOVA_NO_SKIN', submitted)
            manifest = (folder/'shadercache/pipelines.txt').read_text(encoding='utf8')
            # No edits or readbacks in the observed frame. Archive all fixed cache operations
            # without activating these pipelines during ordinary development runs.
            for shader in ('scatter', 'position_history', 'vertex_channels', 'cutout', 'taa', 'gtao_depth'):
                self.assertEqual(f'\tnova/{shader}.slang\t' in manifest, recording, shader)
            self.assertEqual(manifest.count('\tnova/exposure.slang\t'), 2 if recording else 0)
            variants = [line.split('\t')[-1].split('\x1f') for line in manifest.splitlines() if '\tnova/resolve.slang\t' in line]
            self.assertIn(submitted, variants)
            self.assertEqual(len(variants), 2 if recording else 1)
            if recording:
                plain = next(flags for flags in variants if 'NOVA_NO_HAIR' in flags)
                self.assertEqual(set(plain), set(submitted) | {'NOVA_NO_HAIR','NOVA_NO_SKIN'})
                self.assertEqual(prepared['defines'], plain)
                self.assertGreaterEqual(prepared['createMs'], 0)
            else:
                self.assertIsNone(prepared)

    @unittest.skipUnless((pkg.REPO / 'build/native/dev/bin/nova.exe').is_file(), 'requires Dev')
    def test_virtual_texture_recording_tracks_source_bytes_and_keeps_runtime_overrides(self):
        import numpy as np
        from .pngio import write_png
        image = self.project / 'input.png'
        (self.project / 'nova.json').write_text(json.dumps({'render': {'virtualTextures': {
            'enabled': False, 'backend': 'cpu', 'poolMB': 6, 'lodBias': 1.75}}}), encoding='utf8')
        (self.project / 'src/main.ts').write_text("""import {VirtualTextureSystem,VirtualTextureSet} from 'nova';
            const set = VirtualTextureSet.bake('.nova/vt/color.nvt', [{file:'input.png'}]);
            const vt = VirtualTextureSystem.shared, t = set.texture(0);
            if (vt.settings.lodBias !== 1.75 || vt.slotWord(t) !== null) throw Error('late settings');
            vt.settings.enabled = true; vt.settings.lodBias = .375;
            if (vt.slotWord(t) === null || vt.settings.lodBias !== .375) throw Error('override lost');
            set.dispose();""", encoding='utf8')
        take = self.root / 'take'
        cache = take / 'rec/shadercache'
        cache.mkdir(parents=True)
        (cache / 'pipelines.txt').touch()
        log = take / 'bakes.txt'
        paths = []
        for level in (0, 0, 255):
            write_png(image, np.full((128,128,3), level, dtype=np.uint8))
            # Same length, same timestamp. PNG permits trailing data after IEND.
            image.write_bytes(image.read_bytes().ljust(1024, b'\0'))
            os.utime(image, (1700000000,1700000000))
            rc, _, _, err = pkg.run_exe(pkg.REPO/'build/native/dev/bin/nova.exe', ['run', str(self.project),
                'headless=1','ctl=0','hot=0','frames=1','res=32x32'], env=dict(os.environ, NOVA_RECORD_BAKES=str(log)))
            self.assertEqual(rc, 0, err[-1000:])
            paths.append(log.read_text(encoding='utf8').splitlines()[-1].split('\t'))
            if level == 0:
                files, _ = pkg.recorded_files(take, self.project)
                self.assertEqual(files['/vt/' + paths[-1][0][3:] + '.nvt'], Path(paths[-1][1]))
        self.assertEqual(paths[0], paths[1])
        self.assertEqual(paths[1][0], paths[2][0])
        self.assertNotEqual(paths[1][1], paths[2][1])
        with self.assertRaisesRegex(ValueError, 'conflicting virtual texture'):
            pkg.recorded_files(take, self.project)

    def test_recording_generation_is_complete_or_unchanged(self):
        opts = pkg.parse([str(self.project)])
        stage = self.project / '.nova/package-stage'
        stage.mkdir(parents=True)
        baked = self.project / '.nova/cache/item.nbake'
        baked.parent.mkdir()
        baked.write_bytes(b'model')
        runtime = self.root / 'bin'
        runtime.mkdir()
        (runtime / 'nova.exe').write_bytes(b'engine')
        self.enterContext(patch.object(pkg, 'SHIPPING_BIN', runtime))
        shader = self.project / 'shaders/main.slang'
        shader.parent.mkdir()
        shader.write_bytes(b'red')
        resources = {'main.js': self.project / 'src/main.ts'}
        spec = {'package': {'record': [['input=tests/input.json']]}}
        event = self.project / 'tests/input.json'
        event.parent.mkdir()
        event.write_bytes(b'input')

        def record(project, config, take, frames, probes):
            cache = take / 'rec/shadercache'
            cache.mkdir(parents=True)
            (cache / 'x.nsc').write_bytes(b'NSC2' + (12).to_bytes(4, 'little') + b'DXILprivate')
            (take / 'bakes.txt').write_text('asset|1\t' + str(baked), encoding='utf8')
            return cache, None, {'runs': []}

        def run(fresh):
            return pkg.recording(dict(opts, record=fresh), spec, stage, resources, ())

        with patch.object(pkg, 'record_runs', record):
            files, count, info, _ = run(True)
        self.assertEqual(files['shadercache/x.nsc'][-4:], b'DXIL')
        self.assertEqual(count, 1)
        with patch.object(pkg, 'record_runs', side_effect=RuntimeError('interrupted')), self.assertRaises(RuntimeError):
            run(True)
        self.assertEqual(run(False)[2]['generation'], info['generation'])
        take = stage / info['generation']
        for path in (shader, baked, take / 'rec/shadercache/x.nsc', resources['main.js'], runtime / 'nova.exe', event):
            original = path.read_bytes()
            path.write_bytes(original.replace(b'DXIL', b'EDIT') if path.suffix == '.nsc' else b'changed')
            with self.assertRaisesRegex(ValueError, 'without --no-record'):
                run(False)
            path.write_bytes(original)
        baked.unlink()
        with self.assertRaisesRegex(ValueError, 'missing recorded bake'):
            run(False)

    def test_runtime_and_sidecar_collisions_are_rejected(self):
        for out in [pkg.SHIPPING_BIN, self.root / "Game.symbols", self.root / "Game.verify", self.root / "Game.package.json"]:
            with self.subTest(out=out): self.reject(out)
