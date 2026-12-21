"""The job ID represents one attempt, even on failure or interruption."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from . import cmd_job as job
from .common import summary


class ProjectJobs(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix='jobs-测试-')
        self.addCleanup(temp.cleanup)
        self.project = Path(temp.name).resolve()
        (self.project / 'nova.json').write_text('{}')
        self.root = job.directory(self.project, 'probe')

    def call(self, *args):
        with redirect_stdout(StringIO()) as out:
            rc = job.main(SimpleNamespace(rest=[str(self.project), *args]))
        data = json.loads(out.getvalue())
        self.assertEqual(rc, data['exit'])
        return data

    def test_failure_retrievable_without_second_dispatch(self):
        def fail(argv):
            self.assertEqual(argv, ['test', str(self.project), '--filter', 'x'])
            return summary('test', 'failed', 2, failed=1)
        command = ['test', '--filter', 'x']
        with patch('nova_tools.cli.main', side_effect=fail) as run, patch.object(job, 'launch') as launch:
            for _ in range(2):
                self.assertEqual(job.worker(self.project, 'probe', command), 0)
            run.assert_called_once()
            first = self.call('probe', 'wait', '0')
            self.assertEqual((first['result'], first['outcome'], first['exit']), ('finished', 'failed', 2))
            self.assertEqual(job.read(Path(first['report']))['failed'], 1)
            self.assertLessEqual(first['finished'], first['ready'])
            again = self.call('probe', *command)
            self.assertTrue(again['reused'])
            for key in ('pid', 'elapsed_s', 'observed', 'pickup_s'):
                self.assertEqual(again[key], first[key])
            self.assertEqual(self.call('probe', 'test')['exit'], 5)
            launch.assert_not_called()

    def test_project_lock_and_interruption(self):
        self.root.mkdir(parents=True)
        job.publish(self.root / 'request.json', dict(command=['check'], pid=12, started=1, cwd=job.os.getcwd()))
        with job.lease(self.root.parent / 'writer.lock') as owner, job.lease(self.root / 'running.lock') as active:
            self.assertTrue(owner and active)
            self.assertEqual(self.call('probe', 'wait', '0')['result'], 'running')
            self.assertEqual(job.worker(self.project, 'other', ['test']), 3)
            self.assertFalse(job.directory(self.project, 'other').exists())
        with patch.object(job, 'launch') as launch:
            self.assertEqual(self.call('probe', 'check')['result'], 'interrupted')
            launch.assert_not_called()

    def test_worker_exception_is_not_success(self):
        with patch('nova_tools.cli.main', side_effect=RuntimeError('probe failure')):
            job.worker(self.project, 'probe', ['check'])
        result = self.call('probe', 'status')
        self.assertEqual(result['exit'], 1)
        self.assertIn('probe failure', result['tail'])

    def test_reject_invalid_actions(self):
        with patch.object(job, 'launch') as launch:
            for args in (('../', 'check'), ('abc', 'shell'), ('abc', 'status'), ('abc', 'wait', 'nan'),
                         ('abc', 'wait', '-1'), ('abc', 'status', 'other')):
                self.assertEqual(self.call(*args)['exit'], 5)
            launch.assert_not_called()
