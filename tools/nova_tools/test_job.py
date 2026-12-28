"""The job ID represents one attempt, even on failure or interruption."""
from contextlib import chdir, redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from . import cli, cmd_job as job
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

    def invoke(self, *args, expected=0):
        with redirect_stdout(StringIO()) as out:
            code = cli.main(args)
        data = json.loads(out.getvalue())
        self.assertEqual(code, expected, data)
        return data

    def test_async_run_preserves_config_and_project_and_reuses_explicit_job(self):
        def launch(root, project, key, command):
            self.assertEqual(project, self.project)
            self.assertEqual(command, ['run', '--config', 'shipping', 'frames=2'])
            job.worker(project, key, command)

        with patch('nova_tools.onboarding.native_status', return_value={'ok': True}) as status, \
                patch.object(job, 'launch', side_effect=launch) as start, \
                patch('nova_tools.engine_run.exe_path', return_value=self.project / 'nova.json'), \
                patch('nova_tools.cmd_run.subprocess.Popen') as popen:
            proc = popen.return_value.__enter__.return_value
            proc.pid, proc.stdout = 44, [b'{"result":"ok","exit":0}']
            proc.wait.return_value = 0
            run = self.invoke('run', '--config', 'shipping', str(self.project), '--async', '--frames', '2')
            self.assertEqual(run['outcome'], 'ok')
            self.assertNotIn('ctl_args', run)
            self.assertEqual(popen.call_args.args[0][1:], ['run', str(self.project), 'frames=2'])
            status.assert_called_with('shipping')
            args = ['job', str(self.project), run['id'], 'run']
            self.assertTrue(self.invoke(*args, 'frames=2', 'config=shipping')['reused'])
            self.invoke(*args, 'frames=3', expected=5)
            self.invoke(*args, 'frames=bad', expected=5)
            self.invoke('run', str(self.project), '--async', '--async', expected=5)
            start.assert_called_once()
            popen.assert_called_once()

    def test_run_help_cwd_and_paired_job_recovery(self):
        self.assertIn('run', self.invoke('--help', '--json')['background'])
        self.assertIn('--async', self.invoke('run', '-h', '--json')['parameters'])
        self.assertIn('ctl_args', self.invoke('job', 'wait', '-h', '--json')['outputs'])
        root = self.project / 'pair'
        paired = root / 'project'
        paired.mkdir(parents=True)
        (paired / 'nova.json').touch()
        with patch.object(cli, 'LOCAL_TOOLS', True), patch.object(cli, 'REPO', root / 'nova'), \
                patch.object(job, 'LOCAL_TOOLS', True), patch.object(job, 'REPO', root / 'nova'), \
                patch('nova_tools.onboarding.native_status', return_value={'ok': True}), \
                patch.object(job, 'launch') as start:
            def launch(folder, project, key, command):
                folder.mkdir(parents=True)
                job.publish(folder / 'request.json', dict(command=command, started=1, pid=23, cwd=job.os.getcwd()))
            start.side_effect = launch
            for cwd, expected in ((root, paired), (self.project, self.project)):
                with chdir(cwd):
                    run = self.invoke('run', '--async', '--config=dev', 'frames=1', expected=1)
                    self.assertEqual(run['result'], 'interrupted')
                    self.assertEqual(start.call_args.args[1], expected)
                    item, = self.invoke('job', 'list')['jobs']
                    self.assertEqual(item['status_args'], run['status_args'])

    def test_control_matches_child_and_custom_run_directory_only_while_running(self):
        self.root.mkdir(parents=True)
        job.publish(self.root / 'request.json', dict(command=['run'], started=1, pid=23))
        folder = self.project / 'custom'
        folder.mkdir()
        options = {'run-dir': str(folder)}
        with job.lease(self.root / 'running.lock'):
            self.assertEqual(self.call('probe', 'status')['control'], 'pending')
            job.run_started(self.root, self.project, 44, 'dev', options)
            pipe = r'\\.\pipe\nova-44'
            for pid, name in ((23, pipe), (44, 'wrong')):
                job.publish(folder / 'ctl-44.json', dict(pipe=name, pid=pid))
                self.assertNotIn('ctl_args', self.call('probe', 'status'))
            job.publish(folder / 'ctl-44.json', dict(pipe=pipe, pid=44))
            row = self.invoke('job', 'list', str(self.project))['jobs'][0]
            result = self.invoke(*row['status_args'])
            self.assertEqual(result['ctl_args'], ['ctl', '--pipe', pipe, 'time.get'])
            self.assertEqual(result['quit_args'], ['ctl', '--pipe', pipe, 'quit'])
            for config, extra in [('shipping', {}), ('dev', {'ctl': 'off'}), ('profile', {})]:
                job.run_started(self.root, self.project, 44, config, options | extra)
                result = self.invoke(*row['wait_args'], '0')
                self.assertEqual('ctl_args' in result, config == 'profile')
                self.assertNotIn('quit_args', result)
        self.assertNotIn('ctl_args', self.call('probe', 'status'))
