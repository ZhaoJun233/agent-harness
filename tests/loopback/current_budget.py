"""Run after cargo build --offline --locked -p lockbay-daemon --bin lockbayd."""

import os
import sqlite3
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import patch

import psutil

from current_audit import COMMAND, records, running
from current_transport import hook
from local_daemon import ROOT, until

PROGRAM = '''
import os, subprocess, sys, time
from pathlib import Path
home = Path(__file__).parent
task = os.environ['LOCKBAY_TASK_ID']
mode = (home / task).read_text()
phase = sys.argv[1]
with (home / (task + '.calls')).open('a') as log:
    print(phase, file=log)
if mode == 'rounds':
    if phase == 'verify':
        sys.exit(1)
    rounds = (home / (task + '.calls')).read_text().splitlines().count('main')
    time.sleep(0.45 if rounds == 1 else 1.75)
elif mode == 'approval':
    while not (home / 'go').exists():
        time.sleep(0.03)
elif mode == phase:
    child = subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(40)'])
    marker = home / (task + '.pid')
    marker.write_text(str(child.pid))
    child.wait()
print('ok')
'''
COMMAND_LINE = 'python -B -u -m lb_budget '


@contextmanager
def isolated():
    with tempfile.TemporaryDirectory(prefix='lb-budget-') as folder:
        home = Path(folder).resolve()
        repo = home / 'sample-repo'
        with patch.dict(os.environ, GIT_ALLOW_PROTOCOL='file', PYTHONPATH=str(home)):
            subprocess.run(['git', 'clone', '-q', '--depth=1', '--no-tags', ROOT.as_uri(), repo],
                           check=True, timeout=45)
            (home / 'lb_budget.py').write_text(PROGRAM)
            with running(repo) as (api, base):
                yield home, api, base


def create(ctx, mode, verify=False):
    home, api, base = ctx
    task = dict(title=mode, prompt=mode)
    if verify:
        task['verify_cmd'] = COMMAND_LINE + 'verify'
    key = api.post(base + '/tasks', json=task).raise_for_status().json()['task_id']
    (home / key).write_text(mode)
    return key


@contextmanager
def pool(ctx, seconds=2, verify=10, count=1):
    _, api, base = ctx
    config = dict(preset_id='custom', custom_cmd=COMMAND_LINE + 'main', auto_fix=True,
                  agent_ids=[f'agent-{i+1}' for i in range(count)],
                  task_timeout_sec=seconds, verify_timeout_sec=verify)
    api.post(base + '/orchestrator/start', json=config).raise_for_status()
    try:
        yield
    finally:
        api.post(base + '/orchestrator/stop').raise_for_status()


def row(ctx, key):
    _, api, base = ctx
    rows = api.get(base + '/tasks').raise_for_status().json()
    return next(item for item in rows if item['task_id'] == key)


def usage(repo, key):
    path = repo / '.harness' / 'blackboard.db'
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        return db.execute('SELECT execution_ns,verification_ns FROM tasks WHERE task_id=?',
                          (key,)).fetchone()


def terminal(ctx, key):
    def finished():
        result = row(ctx, key)
        if result['status'] in ('FAILED', 'COMPLETED'):
            return result
    return until(finished, 30)


def exhausted(ctx, key, calls, attempts=1):
    result = terminal(ctx, key)
    actual = (ctx[0] / (key + '.calls')).read_text().splitlines()
    print(result['status'], result['attempt_count'], actual, result['summary_result'])
    assert result['status'] == 'FAILED' and result['attempt_count'] == attempts
    assert result['summary_result'] == 'Task budget exhausted'
    assert result['snapshot_commit'] is None and actual == calls
    event, = records(ctx[0] / 'state' / 'audit.db')
    assert event[3:] == ('stop', 'stopped', 'kill', 'none')
    print('one persisted stop event')


class TaskBudget(unittest.TestCase):
    def test_rounds_and_manual_retry(self):
        with isolated() as ctx:
            home, api, base = ctx
            key = create(ctx, 'rounds', verify=True)
            with pool(ctx):
                exhausted(ctx, key, ['main', 'verify', 'main'])
            used = usage(home / 'sample-repo', key)
            print('auto-fix exhausted ns', used)
            self.assertGreaterEqual(used[0], 2_000_000_000)
            self.assertGreater(used[1], 0)
            api.post(base + '/tasks/' + key + '/retry', json={}).raise_for_status()
            with pool(ctx):
                exhausted(ctx, key, ['main', 'verify', 'main'], attempts=2)
            self.assertEqual(usage(home / 'sample-repo', key), used)

    def test_overlapping_approval_waits(self):
        with isolated() as ctx:
            home, api, base = ctx
            key = create(ctx, 'approval')
            pending = base + '/approvals'
            with pool(ctx), ThreadPoolExecutor(max_workers=2) as workers:
                until(lambda: (home / (key + '.calls')).exists(), 30)
                cwd = Path(row(ctx, key)['worktree_path'])
                replies = [workers.submit(api.send, hook(api, cwd, COMMAND + str(i))) for i in range(2)]
                def pair():
                    rows = api.get(pending).raise_for_status().json()
                    return rows if len(rows) == 2 else None
                requests = until(pair)
                for request in requests:
                    time.sleep(1.2)
                    assert row(ctx, key)['status'] == 'WAITING_APPROVAL'
                    api.post(pending + '/' + request['request_id'], json={'approved': True}).raise_for_status()
                assert all(reply.result(timeout=5).raise_for_status().json()['allowed'] for reply in replies)
                assert row(ctx, key)['status'] == 'RUNNING'
                (home / 'go').touch()
                assert terminal(ctx, key)['status'] == 'COMPLETED'
                print('2 overlapping waits > task limit; resumed and completed')

    def test_verify_tree_and_neighbor(self):
        with isolated() as ctx:
            home, api, base = ctx
            key = create(ctx, 'verify', verify=True)
            other = create(ctx, 'approval')
            with pool(ctx, seconds=15, verify=3, count=2):
                marker = home / (key + '.pid')
                until(lambda: marker.exists() and marker.stat().st_size, 30)
                leaf = psutil.Process(int(marker.read_text()))
                slot = next(item for item in api.get(base + '/agents').json()['agents']
                            if item['current_task_id'] == key)
                tree = [leaf]
                while tree[-1].pid != slot['pid']:
                    tree.append(tree[-1].parent())
                assert len(tree) >= 2 and all(proc.is_running() for proc in tree)
                exhausted(ctx, key, ['main', 'verify'])
                assert all(not proc.is_running() for proc in tree)
                assert row(ctx, other)['status'] == 'RUNNING'
                (home / 'go').touch()
                assert terminal(ctx, other)['status'] == 'COMPLETED'
                print('reaped', len(tree), 'processes; neighbor completed')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
