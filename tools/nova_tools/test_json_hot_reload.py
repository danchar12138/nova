from pathlib import Path
from tempfile import TemporaryDirectory
import json
import time
import unittest

from .common import REPO
from .engine_run import RunningEngine, wait_for


@unittest.skipUnless((REPO / 'build/dev/bin/nova.exe').is_file()
                     and (REPO / 'third_party/_downloads/esbuild/package/esbuild.exe').is_file(),
                     'build Nova and fetch esbuild first')
class JsonHotReloadTests(unittest.TestCase):
    def test_runtime_json_does_not_reload_but_imported_json_does(self):
        with TemporaryDirectory(prefix='nova-hotwatch-') as directory:
            project = Path(directory)
            (project / 'src').mkdir()
            (project / 'saves').mkdir()
            (project / 'settings.json').write_text('{"value":1}', encoding='utf-8')
            (project / 'nova.json').write_text('{"name":"hotwatch","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'tsconfig.json').write_text(
                '{"extends":' + json.dumps((REPO / 'lib/tsconfig.base.json').as_posix())
                + ',"include":["src"]}', encoding='utf-8')
            (project / 'src/main.ts').write_text(
                'import config from "../settings.json"; import {onFrame,SaveGames} from "nova"; '
                'const h=globalThis as any; h.__novaHotData.loads=(h.__novaHotData.loads||0)+1; '
                'let once=false; onFrame(()=>{if(!once){new SaveGames().write("state",config.value);once=true;}});',
                encoding='utf-8')
            engine = RunningEngine(project, ['headless=1', 'hot=1', 'res=64x64', 'validation=0'])
            try:
                self.assertEqual(wait_for(lambda: engine.ctl.call('eval', {'code': '__novaHotData.loads'})
                                          if engine.alive() else None), 1)
                state = project / 'saves/state.json'
                self.assertTrue(wait_for(state.is_file))
                self.assertEqual(json.loads(state.read_text(encoding='utf-8'))['data'], 1)
                time.sleep(0.3)
                self.assertEqual(engine.ctl.call('eval', {'code': '__novaHotData.loads'}), 1)
                (project / 'settings.json').write_text('{"value":2}', encoding='utf-8')
                self.assertEqual(wait_for(lambda: 2 if engine.ctl.call('eval', {'code': '__novaHotData.loads'}) == 2 else None, timeout=5), 2)
                self.assertTrue(wait_for(lambda: json.loads(state.read_text(encoding='utf-8'))['data'] == 2))
            finally:
                engine.finish()


if __name__ == '__main__':
    unittest.main()
