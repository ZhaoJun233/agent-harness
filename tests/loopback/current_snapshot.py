"""Real daemon, temporary clone, one delayed Git clean filter, two metered peers."""

import os
import shlex
import subprocess
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
from websockets.sync.client import connect

from current_budget import pool, row, terminal
from current_budget_restart import workspace
from current_metering import Gateway, instance, runner, task
from local_daemon import ORIGIN, until

FILTER = '''
import sys, time
from pathlib import Path
home = Path(__file__).parent
marker = home / 'entered'
if not marker.exists():
    marker.write_text(str(time.monotonic()))
    time.sleep(14)
    (home / 'left').write_text(str(time.monotonic()))
sys.stdout.buffer.write(sys.stdin.buffer.read())
'''


def install_delay(repo, path):
    script = repo.parent / 'delay.py'
    script.write_text(FILTER)
    cmd = shlex.join([Path(sys.executable).as_posix(), '-B', script.as_posix()])
    subprocess.run(['git', 'config', '--local', 'filter.delay.clean', cmd], cwd=repo, check=True)
    (repo / '.git/info/attributes').write_text('README.md filter=delay\n')
    # Force Git to recheck the tracked file, leaving its contents unchanged.
    stamp = time.time() + 10
    os.utime(Path(path) / 'README.md', (stamp, stamp))


def slow_snapshot(repo, path):
    install_delay(repo, path)
    (repo.parent / 'go').touch()
    entered = repo.parent / 'entered'
    until(lambda: entered.exists() and entered.stat().st_size, 30)
    return float(entered.read_text())


def probe(ctx, snapshot, caller, billing, start, stream, *, manual=None, inspection=None):
    home, api, base = ctx
    samples = []
    end = (inspection[0] if inspection else home) / 'left'
    finished = threading.Event()

    def watch():
        expired = []
        while not finished.is_set() and time.monotonic() - start < 45:
            try:
                if 'Trusted usage unavailable' in stream.recv(timeout=0.2):
                    expired.append(round(time.monotonic() - start, 3))
            except TimeoutError:
                pass
        print('live expiry warning offsets (s)', expired)
        return expired

    def edit():
        body = dict(worktree_id=snapshot, path='README.md', content='during snapshot', force_overwrite=True)
        response = api.put(base + '/file', json=body)
        print('file write', response.status_code, 'at', round(time.monotonic() - start, 3))
        assert response.status_code == 409 and response.json()['message'] == 'Workspace worktrees busy'
        assert not end.exists()

    def measure(label, operation):
        before = time.monotonic()
        try:
            response = operation()
            result = response.status_code
        except httpx.ReadTimeout:
            response = None
            result = 'ReadTimeout'
        elapsed = time.monotonic() - before
        data = response.json() if result == 200 else None
        flag = data.get('online') if isinstance(data, dict) else None
        print(f'+{before-start:.3f} {label} {elapsed:.4f}s {result} online={flag}')
        samples.append((label, elapsed, result, flag))
        return data

    def send(gate, name, **args):
        return measure(name, lambda: api.post(gate.url + '/events', headers=gate.headers,
                                             json=dict(event=name, **args)))

    def beats():
        while not finished.is_set() and time.monotonic() - start < 45:
            for gate in (caller, billing):
                send(gate, 'heartbeat', attempt=1, tokens=True, currency='USD', runner_sha256=runner())
            finished.wait(1)

    def query():
        while not end.exists() and time.monotonic() - start < 25:
            tasks = measure('tasks', lambda: api.get(base + '/tasks'))
            if tasks and not inspection:
                current = next(r for r in tasks if r['task_id'] == snapshot)
                if manual:
                    assert current == manual[0]
                else:
                    assert current['status'] == 'RUNNING' and current['snapshot_commit'] is None
            measure('status', lambda: api.get(caller.url))
            time.sleep(0.5)

    def other_workspace():
        while not end.exists() and time.monotonic() - start < 25:
            data = measure('other', lambda: api.get((manual or inspection)[1] + '/tasks'))
            assert data in (None, [])
            time.sleep(0.5)

    def calls():
        count = 0
        while not end.exists() and time.monotonic() - start < 25:
            key = f'call-{count}'
            if send(caller, 'begin', attempt=1, request_id=key):
                send(caller, 'settle', request_id=key, tokens=1)
                count += 1
            time.sleep(0.5)
        return count

    with ThreadPoolExecutor(max_workers=8) as workers:
        warnings = workers.submit(watch)
        if not inspection:
            write = workers.submit(edit)
        reads = workers.submit(query)
        if manual or inspection:
            other = workers.submit(other_workspace)
        if manual:
            dependency = workers.submit(api.post, base + '/tasks', json=dict(
                title='dependent', prompt='during cleanup', depends_on=[snapshot]))
        settles = workers.submit(send, billing, 'settle', request_id='in-flight', tokens=3)
        begins = workers.submit(calls)
        time.sleep(0.2)
        renewals = workers.submit(beats)
        try:
            until(lambda: end.exists() and end.stat().st_size, 25)
            print('Git filter duration', float(end.read_text()) - start)
            reads.result()
            settles.result()
            count = begins.result()
            if manual or inspection:
                other.result()
                done = (manual or inspection)[2].result().raise_for_status().json()
            else:
                done = terminal(ctx, snapshot)
            print('completion observed at', round(time.monotonic() - start, 3))
        finally:
            finished.set()
        renewals.result()
    print('post-snapshot ledger', caller.status(), billing.status())
    for label in sorted({r[0] for r in samples}):
        group = [r for r in samples if r[0] == label]
        print(label, 'n', len(group), 'max_s', round(max(r[1] for r in group), 4),
              'timeouts', sum(r[2] == 'ReadTimeout' for r in group), 'offline', sum(r[3] is False for r in group))
    if manual:
        response = dependency.result()
        assert response.status_code == 409 and response.json()['message'] == 'Workspace worktrees busy'
    if not inspection:
        write.result()
    assert not warnings.result()
    assert all(seconds < 5 and code == 200 and online is not False for _, seconds, code, online in samples)
    assert count >= 10 and caller.status()['tokens'] == count and billing.status()['tokens'] == 3
    return done


class SnapshotContention(unittest.TestCase):
    def test_metering_and_tasks(self):
        with workspace() as repo, instance(repo) as (ctx, headers):
            home, api, base = ctx
            snapshot = task(ctx, 'approval')
            caller, billing = [Gateway(ctx, headers, task(ctx, tokens=100)) for _ in range(2)]
            with pool(ctx, seconds=90, count=3):
                until(lambda: (home / (snapshot + '.calls')).exists(), 40)
                for gate in (caller, billing):
                    until(lambda: row(ctx, gate.key)['worktree_path'], 40)
                for gate in (caller, billing):
                    gate.ready()
                    gate.tree()
                agent = row(ctx, caller.key)['assigned_agent_id']
                ticket = api.post('/api/auth/ws-ticket').raise_for_status().json()['ticket']
                url = f"ws://127.0.0.1:{api.base_url.port}/ws/terminal/{base.split('/')[-1]}/{agent}"
                path = row(ctx, snapshot)['worktree_path']
                with connect(url + '?ticket=' + ticket, origin=ORIGIN, proxy=None) as stream:
                    stream.recv(timeout=4)  # discard history from initial handshake
                    caller.ready()
                    billing.ready()
                    billing.send('begin', attempt=1, request_id='in-flight')
                    start = slow_snapshot(repo, path)
                    done = probe(ctx, snapshot, caller, billing, start, stream)
                assert done['status'] == 'COMPLETED' and done['snapshot_commit'] == done['base_commit']
                assert (Path(path) / 'README.md').read_bytes() == (repo / 'README.md').read_bytes()
                body = dict(worktree_id=snapshot, path='README.md', content='after snapshot', force_overwrite=True)
                api.put(base + '/file', json=body).raise_for_status()
                assert (Path(path) / 'README.md').read_text() == 'after snapshot'
                assert api.delete(base + '/tasks/' + caller.key).status_code == 409
                print('completed snapshot', done['snapshot_commit'])


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
