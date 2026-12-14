"""Run against local debug lockbayd; terminates only private test daemons."""

import os
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import httpx

from current_budget import COMMAND, COMMAND_LINE, PROGRAM, create, hook, pool, row, terminal, usage
from local_daemon import ROOT, daemon, until


@contextmanager
def workspace():
    with tempfile.TemporaryDirectory(prefix='lb-interrupt-') as folder:
        home = Path(folder).resolve()
        repo = home / 'sample-repo'
        with patch.dict(os.environ, GIT_ALLOW_PROTOCOL='file', PYTHONPATH=str(home)):
            subprocess.run(['git', 'clone', '-q', '--depth=1', '--no-tags', ROOT.as_uri(), repo],
                           check=True, timeout=45)
            (home / 'lb_budget.py').write_text(PROGRAM)
            yield repo


def crash(server):
    assert server.poll() is None
    server.kill()
    assert server.wait(timeout=10) != 0
    print('interrupted private daemon', server.pid)


def interrupt_segment(server, repo, key, verify):
    started = time.monotonic_ns()
    samples = []
    while time.monotonic_ns() - started < 1_380_000_000:
        sample = usage(repo, key)[int(verify)]
        if not samples or sample != samples[-1][1]:
            samples.append((time.monotonic_ns(), sample))
        time.sleep(0.02)
    sent = time.monotonic_ns()
    crash(server)
    saved = usage(repo, key)
    print('observed execution checkpoints ns', [value for _, value in samples],
          'saved ns', saved, 'last observed change to kill ns', sent - samples[-1][0])
    assert saved[int(verify)] >= samples[-1][1]
    assert all(left[1] < right[1] for left, right in zip(samples, samples[1:]))
    return saved


def start(ctx, verify=False):
    home, api, base = ctx
    key = create(ctx, 'verify' if verify else 'approval', verify=verify)
    config = dict(preset_id='custom', custom_cmd=COMMAND_LINE + 'main', agent_ids=['agent-1'],
                  task_timeout_sec=10, verify_timeout_sec=5, auto_fix=False)
    api.post(base + '/orchestrator/start', json=config).raise_for_status()
    marker = home / (key + ('.pid' if verify else '.calls'))
    until(lambda: marker.exists() and marker.stat().st_size, 30)
    return key


def recover(repo, key, saved):
    time.sleep(0.8)
    for count in (1, 2):
        with daemon(repo, restart=True) as (server, api, base):
            result = row((repo.parent, api, base), key)
            assert result['status'] == 'FAILED' and result['attempt_count'] == 1
            assert result['summary_result'].startswith('Interrupted by unexpected shutdown')
            assert usage(repo, key) == saved
            print('recovery', count, 'unchanged ns', saved)
            crash(server)


class BudgetRestart(unittest.TestCase):
    def test_main_and_verify(self):
        for verify in (False, True):
            with self.subTest(verify=verify), workspace() as repo:
                with daemon(repo) as (server, api, base):
                    key = start((repo.parent, api, base), verify)
                    saved = interrupt_segment(server, repo, key, verify)
                recover(repo, key, saved)
                self.assertGreaterEqual(saved[int(verify)], 1_000_000_000)
                self.assertLessEqual(saved[1], saved[0])
                with daemon(repo, restart=True) as (_, api, base):
                    ctx = repo.parent, api, base
                    response = api.post(base + '/tasks/' + key + '/retry', json={}).raise_for_status()
                    print('retry request seconds', response.elapsed.total_seconds())
                    self.assertEqual(usage(repo, key), saved)
                    neighbor = create(ctx, 'approval')
                    with pool(ctx, seconds=10 if verify else 3, verify=3, count=2):
                        result = terminal(ctx, key)
                        self.assertEqual(result['attempt_count'], 2)
                        self.assertEqual(result['summary_result'], 'Task budget exhausted')
                        until(lambda: (repo.parent / (neighbor + '.calls')).exists(), 30)
                        self.assertEqual(row(ctx, neighbor)['status'], 'RUNNING')
                        (repo.parent / 'go').touch()
                        self.assertEqual(terminal(ctx, neighbor)['status'], 'COMPLETED')
                        end = usage(repo, key)[int(verify)]
                        print('retry final ns', end, 'increment ns', end - saved[int(verify)])
                        self.assertGreaterEqual(end, 3_000_000_000)
                        self.assertLess(end - saved[int(verify)], 2_500_000_000)
                        self.assertEqual(usage(repo, neighbor)[1], 0)

    def test_waiting(self):
        with workspace() as repo, ThreadPoolExecutor(max_workers=1) as workers:
            with daemon(repo) as (server, api, base):
                ctx = repo.parent, api, base
                key = start(ctx)
                time.sleep(0.65)
                cwd = Path(row(ctx, key)['worktree_path'])
                reply = workers.submit(api.send, hook(api, cwd, COMMAND))
                until(lambda: row(ctx, key)['status'] == 'WAITING_APPROVAL')
                time.sleep(0.35)
                paused = usage(repo, key)
                time.sleep(1.1)
                crash(server)
                with self.assertRaises(httpx.TransportError):
                    reply.result(timeout=5)
            saved = usage(repo, key)
            print('pending approval ns', paused, 'after interruption', saved)
            recover(repo, key, saved)
            self.assertEqual(paused, saved)
            self.assertGreaterEqual(saved[0], 650_000_000)
            self.assertEqual(saved[1], 0)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
