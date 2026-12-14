"""Offline integration of a private gateway with real scheduled PTYs and lockbayd."""

import json
import sqlite3
import subprocess
import sys
import time
import unittest
from contextlib import closing, contextmanager
from pathlib import Path

from current_budget import COMMAND_LINE, pool, row, terminal
from current_budget_restart import workspace
from current_metering import Gateway, instance, task
from local_daemon import process, until

# The executor and verifier can only ask the gateway for a call. Neither owns
# a provider client, an event client, an attempt selector, or the meter key.
RUNNER = '''
import os, subprocess, sys, time
from pathlib import Path
home = Path(__file__).parent
task = os.environ['LOCKBAY_TASK_ID']
phase = sys.argv[1]
assert Path.cwd().name == task
with (home / (task + '.calls')).open('a') as log:
    print(phase, file=log)
if (home / task).read_text() == 'tree':
    child = subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(120)'])
    (home / (task + '.pid')).write_text(str(child.pid))
for i in range(4000):
    command = home / (task + '.next')
    if command.exists():
        request = command.read_text()
        command.unlink()
        if request == 'exit':
            print('ok')
            break
        temp = home / (task + '.sending')
        temp.write_text(phase + ' ' + request)
        temp.replace(home / (task + '.request'))
    time.sleep(0.03)
else:
    raise TimeoutError('fixture timed out')
'''


@contextmanager
def adapter(gate, *, interrupt=None, verify=False, replay_only=False):
    script = Path(__file__).resolve().with_name('local_gateway.py')
    config = dict(port=gate.api.base_url.port, workspace=gate.base.split('/')[-1], task=gate.key,
                  attempt=1, verify=verify, interrupt=interrupt, replay_only=replay_only,
                  key=gate.headers['Authorization'].removeprefix('Bearer '))
    args = [sys.executable, '-I', '-u', '-B', script]
    with process(args, cwd=gate.home, stdin=subprocess.PIPE) as child:
        child.stdin.write(json.dumps(config).encode())
        child.stdin.close()
        yield child


def call(gate, request, expected='settled'):
    temp = gate.home / 'command'
    temp.write_text(request)
    temp.replace(gate.home / (gate.key + '.next'))
    if expected is not None:
        reply = gate.home / (gate.key + '.reply')
        until(reply.exists)
        result = reply.read_text()
        reply.unlink()
        print('PTY', request, result)
        assert result == expected


def bills(gate):
    with closing(sqlite3.connect((gate.home / 'outbox.db').as_uri() + '?mode=ro', uri=True)) as db:
        records = db.execute('SELECT request,phase,delivered FROM bills WHERE task=? ORDER BY rowid',
                             (gate.key,)).fetchall()
    print('provider receipts', records)
    return records


class AdapterTest(unittest.TestCase):
    def test_renewal_recovery_and_stop(self):
        with workspace() as repo, instance(repo) as (ctx, headers):
            home, api, base = ctx
            (home / 'lb_budget.py').write_text(RUNNER)
            gate = Gateway(ctx, headers, task(ctx, 'tree', tokens=9))
            with pool(ctx, seconds=90):
                until(lambda: row(ctx, gate.key)['worktree_path'], 40)
                assert gate.status()['paused'] and not (home / (gate.key + '.calls')).exists()
                with adapter(gate, interrupt='late') as child:
                    tree = gate.tree()
                    call(gate, 'first')
                    time.sleep(5.3)
                    assert gate.status()['online']
                    call(gate, 'first', 'denied')
                    disconnect = home / 'disconnect'
                    disconnect.touch()
                    call(gate, 'disconnected', 'offline')
                    until(lambda: not gate.status()['online'])
                    assert gate.status()['paused']
                    gate.send('begin', 409, request_id='unavailable', attempt=1)
                    call(gate, 'offline', 'offline')
                    assert bills(gate) == [('first', 'main', 1)]
                    disconnect.unlink()
                    until(lambda: gate.status()['online'])
                    call(gate, 'late', None)
                    assert child.wait(timeout=10) == 73
                assert gate.status()['paused'] and gate.status()['missing_tokens'] == 1
                assert bills(gate)[-1] == ('late', 'main', 0)
                until(lambda: not gate.status()['online'])
                gate.send('begin', 409, request_id='down', attempt=1)
                print('adapter exited, lease expired, admission rejected')
                with adapter(gate):
                    until(lambda: not gate.status()['paused'])
                    assert gate.status()['tokens'] == 6 and gate.status()['requests'] == 2
                    call(gate, 'late', 'denied')
                    call(gate, 'last', None)
                    gate.exhausted(tree)
                    until(lambda: bills(gate)[-1] == ('last', 'main', 1))
                    assert gate.status()['requests'] == 3 and gate.status()['costs'] == {'USD': 6}
                    time.sleep(1)
                    assert row(ctx, gate.key)['attempt_count'] == 1
            assert bills(gate) == [(name, 'main', 1) for name in ['first', 'late', 'last']]

    def test_daemon_restart_before_delivery(self):
        with workspace() as repo:
            with instance(repo) as (ctx, headers):
                home, api, base = ctx
                (home / 'lb_budget.py').write_text(RUNNER)
                gate = Gateway(ctx, headers, task(ctx, 'tree', tokens=3))
                with pool(ctx, seconds=60):
                    until(lambda: row(ctx, gate.key)['worktree_path'], 40)
                    with adapter(gate, interrupt='owed') as child:
                        gate.tree()
                        call(gate, 'owed', None)
                        assert child.wait(timeout=10) == 73
                    assert gate.status()['missing_tokens'] == 1
                other = task(ctx)
            with instance(repo, restart=True) as (ctx, fresh):
                assert fresh != headers
                gate = Gateway(ctx, fresh, gate.key)
                Gateway(ctx, headers, gate.key).send('settle', 401, request_id='owed', tokens=3)
                with adapter(gate, replay_only=True) as child:
                    assert child.wait(timeout=10) == 0
                assert bills(gate) == [('owed', 'main', 1)]
                Gateway(ctx, fresh, other).send('settle', 409, request_id='owed', tokens=3)
                gate.send('settle', 409, request_id='owed', tokens=4)
                assert gate.status()['tokens'] == 3 and gate.status()['requests'] == 1
                assert terminal(ctx, gate.key)['summary_result'] == 'Task budget exhausted'
                print('replayed under rotated key, stale key 401, wrong task and conflicting amount 409')

    def test_executor_and_verifier(self):
        with workspace() as repo, instance(repo) as (ctx, headers):
            home, api, base = ctx
            (home / 'lb_budget.py').write_text(RUNNER)
            data = dict(title='verify', prompt='local', verify_cmd=COMMAND_LINE + 'verify', usage_limits={'tokens': 8})
            key = api.post(base + '/tasks', json=data).raise_for_status().json()['task_id']
            (home / key).write_text('verify')
            gate = Gateway(ctx, headers, key)
            with pool(ctx, seconds=60, verify=30):
                until(lambda: row(ctx, key)['worktree_path'], 40)
                with adapter(gate, verify=True):
                    for phase in ('main', 'verify'):
                        marker = home / (key + '.calls')
                        until(lambda: marker.exists() and phase in marker.read_text().splitlines())
                        call(gate, phase)
                        call(gate, 'exit', None)
                    assert terminal(ctx, key)['status'] == 'COMPLETED'
                    assert bills(gate) == [('main', 'main', 1), ('verify', 'verify', 1)]
                    assert gate.status()['tokens'] == 7 and gate.status()['costs'] == {'USD': 3}


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
