"""Exercise the operator CLI only on private daemon and workspace state."""

import hashlib
import runpy
import sqlite3
import subprocess
import sys
import time
import unittest
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import patch

from current_audit import records
from current_budget import COMMAND_LINE, pool, row, terminal, usage
from current_budget_restart import workspace
from current_metering import COST, Gateway, instance
from local_daemon import ROOT, process, until
from local_gateway import digest

# Keep both WALs live across daemon exit. A process exit without SQLite close
# leaves genuine committed frames and a disposable shared-memory index.
KEEP = '''
import os, sqlite3, sys
connections = [sqlite3.connect(path) for path in sys.argv[1:]]
for db in connections:
    assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
    db.execute('SELECT count(*) FROM sqlite_schema').fetchone()
print('ready', flush=True)
sys.stdin.read(1)
os._exit(0)
'''


def paths(repo):
    return repo / '.harness/blackboard.db', repo.parent / 'state/audit.db'


@contextmanager
def keeper(repo):
    with process([sys.executable, '-I', '-B', '-c', KEEP, *paths(repo)], stdin=subprocess.PIPE,
                 stdout=subprocess.PIPE) as child:
        assert child.stdout.readline().strip() == b'ready'
        yield
        child.stdin.close()
        assert child.wait(timeout=10) == 0


def command(repo, mode, folder, reject=False):
    args = [sys.executable, '-I', '-B', ROOT / 'scripts/lockbay_backup.py', mode, repo, repo.parent / 'state', folder]
    result = subprocess.run(args, capture_output=True, text=True, timeout=30)
    print(subprocess.list2cmdline(args), 'exit', result.returncode, result.stdout)
    if reject:
        print('expected refusal', result.stderr.splitlines()[-1])
        assert result.returncode != 0 and reject in result.stderr
    else:
        assert result.returncode == 0, result.stderr


def sample(pair):
    board, audit = pair
    for path in pair:
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
            assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
    with closing(sqlite3.connect(board.as_uri() + '?mode=ro', uri=True)) as db:
        tasks, limits, requests = [db.execute('SELECT * FROM ' + t + ' ORDER BY rowid').fetchall()
                                   for t in ('tasks', 'meter_limits', 'meter_requests')]
    events = records(audit)
    print('integrity_check ok x2, tasks/limits/requests/audit7', *(len(r) for r in (tasks, limits, requests, events)))
    return tasks, limits, requests, events


def create(ctx, headers):
    home, api, base = ctx
    body = dict(title='local', prompt='sample', verify_cmd=COMMAND_LINE + 'verify',
                usage_limits=dict(tokens=10, cost=COST))
    key = api.post(base + '/tasks', json=body).raise_for_status().json()['task_id']
    (home / key).write_text('verify')
    return Gateway(ctx, headers, key)


def run(gate, name):
    with pool(gate.ctx, seconds=60, verify=30):
        until(lambda: row(gate.ctx, gate.key)['worktree_path'], 40)
        gate.send('heartbeat', attempt=1, tokens=True, currency='USD', runner_sha256=digest(True))
        gate.tree()
        time.sleep(0.4)
        for number in (1, 2):
            request = f'{name}-{number}'
            gate.send('begin', attempt=1, request_id=request)
            gate.send('settle', request_id=request, tokens=number + 3, cost=dict(currency='USD', minor=number * 2))
        gate.api.post(gate.base + '/agents/agent-1/kill').raise_for_status()
        result = terminal(gate.ctx, gate.key)
        assert result['status'] == 'FAILED'
    ledger = gate.status()
    assert ledger['tokens'] == 9 and ledger['costs'] == {'USD': 6} and ledger['requests'] == 2
    print(name, result['status'], ledger)
    return result, ledger


def raw(pair):
    files = [path.with_name(path.name + suffix) for path in pair for suffix in ('', '-wal', '-shm')]
    print('family sizes', [f.stat().st_size for f in files])
    assert all(f.stat().st_size for f in files)
    return {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in files}


class Backup(unittest.TestCase):
    def test_round_trip(self):
        with workspace() as repo:
            pair = paths(repo)
            hot, cold = [repo.parent / mode for mode in ('hot', 'cold')]
            with instance(repo) as (ctx, headers):
                gate = create(ctx, headers)
                # Check the daemon's default DELETE journal before the WAL exercise.
                default = repo.parent / 'initial'
                command(repo, 'hot', default)
                assert sample(pair) == sample([default / p.name for p in pair])
                with keeper(repo):
                    result, ledger = run(gate, 'base')
                    used = usage(repo, gate.key)
                    print('execution and verification ns', used)
                    assert 0 < used[1] <= used[0]
                    baseline = sample(pair)
                    assert len(baseline[-1]) == 1
                    raw(pair)
                    command(repo, 'hot', hot)
                    command(repo, 'restore', hot, 'Cannot lock daemon.lock')
                    command(repo, 'cold', cold, 'Cannot lock daemon.lock')
                original = raw(pair)
            command(repo, 'cold', cold)
            assert raw([cold / 'raw' / p.name for p in pair]) == original
            for folder in (hot, cold):
                assert sample([folder / p.name for p in pair]) == baseline
                with instance(repo, restart=True) as (ctx, headers), keeper(repo):
                    extra = create(ctx, headers)
                    run(extra, 'after')
                    changed = sample(pair)
                    assert list(map(len, changed)) == [2, 2, 4, 2]
                    # Clean post-point Git artifacts explicitly. Database restore never edits Git.
                    ctx[1].delete(ctx[2] + '/worktrees/' + extra.key).raise_for_status()
                dirty = raw(pair)
                bad = folder / 'audit.db'
                data = bad.read_bytes()
                bad.write_bytes(data[:-1])
                command(repo, 'restore', folder, 'Digest mismatch')
                assert raw(pair) == dirty
                bad.write_bytes(data)
                # Fail after installing the first image. All previous bytes,
                # including both dirty WALs, must be restored together.
                restore = runpy.run_path(str(ROOT / 'scripts/lockbay_backup.py'))['restore']
                rename = Path.rename

                def interrupt(path, destination):
                    if destination == pair[1] and path.parent.name.startswith('tmp'):
                        raise OSError('simulated second install failure')
                    return rename(path, destination)

                with patch.object(Path, 'rename', interrupt), self.assertRaisesRegex(OSError, 'second install'):
                    restore(pair, folder)
                assert raw(pair) == dirty
                print('second installation failed, six original files byte-identical')
                command(repo, 'restore', folder)
                assert all(not p.with_name(p.name + suffix).exists() for p in pair
                           for suffix in ('-wal', '-shm', '-journal'))
                assert sample(pair) == baseline
                with instance(repo, restart=True) as (ctx, headers):
                    restored = Gateway(ctx, headers, gate.key)
                    assert ctx[1].get(ctx[2] + '/tasks').raise_for_status().json() == [result]
                    assert restored.status() == ledger and usage(repo, gate.key) == used
                    restored.send('settle', request_id='base-1', tokens=4, cost=dict(currency='USD', minor=2))
                    restored.send('settle', 409, request_id='base-1', tokens=5)
                    restored.send('settle', 409, request_id='after-1', tokens=4)
                    assert sample(pair) == baseline
                    print(folder.name, 'exact match, replay idempotent, conflict and unknown rejected')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
