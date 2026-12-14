"""Concurrent online backups with a causally ordered stream of real daemon writes."""

import sqlite3
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, nullcontext
from pathlib import Path

from current_backup import command, keeper, paths, sample
from current_budget import COMMAND, hook, pool, row, usage
from current_budget_restart import workspace
from current_metering import Gateway, instance, task
from local_daemon import until

COST = dict(currency='USD', minor=2)


def write(gate, stop, finished):
    api = gate.api
    pending = gate.base + '/approvals'
    cwd = Path(row(gate.ctx, gate.key)['worktree_path'])
    with ThreadPoolExecutor(max_workers=1) as workers:
        while not stop.is_set():
            gate.ready()
            rid = 'active-' + str(len(finished))
            gate.send('begin', attempt=1, request_id=rid)
            reply = workers.submit(api.send, hook(api, cwd, COMMAND))
            request, = until(lambda: api.get(pending).raise_for_status().json())
            api.post(pending + '/' + request['request_id'], json={'approved': False}).raise_for_status()
            assert not reply.result(timeout=5).raise_for_status().json()['allowed']
            gate.send('settle', request_id=rid, tokens=1, cost=COST)
            finished.append(rid)


def verify_point(image, key):
    tasks, limits, requests, events = sample(image)
    with closing(sqlite3.connect(image[0].as_uri() + '?mode=ro', uri=True)) as db:
        owner, status, elapsed = db.execute('SELECT task_id,status,execution_ns FROM tasks').fetchone()
    assert owner == key and status in ('RUNNING', 'WAITING_APPROVAL') and elapsed > 0
    assert limits == [(key, 10000, 'USD', 20000)] and len(tasks) == 1
    billed = len(requests) - int(requests[-1][3] is None)
    for i, receipt in enumerate(requests):
        assert receipt == ('active-' + str(i), key, 1, *((1, 'USD', 2) if i < billed else (None,) * 3))
    # begin -> pending audit -> denied audit -> settle. Every cut must respect this order.
    assert 2 * billed <= len(events) <= 2 * len(requests)
    assert len({item[1] for item in events}) == len(events)
    pairs = {}
    for item in events:
        assert item[3:] in [('git_config_override', 'pending', 'requested', 'none'),
                            ('git_config_override', 'denied', 'decision', 'none')]
        pairs.setdefault(item[2], []).append(item[4])
    assert sum(sorted(v) == ['denied', 'pending'] for v in pairs.values()) == len(events) // 2
    assert all('pending' in v for v in pairs.values()) and len(pairs) == (len(events)+1)//2
    print('consistent cut', status, 'ns', elapsed, 'billed', billed, 'audit', len(events))
    return (tasks, limits, requests, events), elapsed


def exercise(repo, wal):
    pair = paths(repo)
    finished, stop = [], threading.Event()
    with instance(repo) as (ctx, headers), (keeper(repo) if wal else nullcontext()):
        key = task(ctx, tokens=10000, cost=dict(currency='USD', minor=20000))
        gate = Gateway(ctx, headers, key)
        with pool(ctx, seconds=90), ThreadPoolExecutor(max_workers=1) as writers:
            gate.ready()
            gate.tree()
            writer = writers.submit(write, gate, stop, finished)
            try:
                until(lambda: writer.done() or len(finished) >= 6 and usage(repo, key)[0] > 0)
                cuts = []
                for index in range(4):
                    folder = repo.parent / f'hot-{index}'
                    before = len(finished)
                    command(repo, 'hot', folder)
                    after = len(finished)
                    cuts.append(after - before)
                    baseline, elapsed = verify_point([folder / p.name for p in pair], key)
                    assert before <= len(baseline[2]) <= after + 1
                print('WAL audit', wal, 'completed cycles during CLI', cuts)
                assert sum(cuts) >= 2
                until(lambda: writer.done() or len(finished) >= len(baseline[2]) + 3)
            finally:
                stop.set()
                writer.result(timeout=15)
            assert gate.status()['tokens'] == len(finished)
    command(repo, 'restore', folder)
    assert all(not p.with_name(p.name + ext).exists() for p in pair for ext in ('-wal', '-shm', '-journal'))
    assert sample(pair) == baseline
    with instance(repo, restart=True) as (ctx, headers):
        restored = Gateway(ctx, headers, key)
        state = row(ctx, key)
        assert state['status'] == 'FAILED' and state['summary_result'] == 'Interrupted by unexpected shutdown'
        assert usage(repo, key) == (elapsed, 0)
        assert sample(pair)[1:] == baseline[1:]
        for entry in (baseline[2][0], baseline[2][-1]):
            for _ in range(2):
                restored.send('settle', request_id=entry[0], tokens=1, cost=COST)
            restored.send('settle', 409, request_id=entry[0], tokens=3)
        restored.send('settle', 409, request_id=finished[-1], tokens=1)
        n = len(baseline[2])
        ledger = restored.status()
        assert ledger['requests'] == ledger['tokens'] == n and ledger['costs'] == {'USD': 2*n}
        assert sample(pair)[-1] == baseline[-1]
        print('restored exact, clean companions, interrupted task, replay once per ID', ledger)


class ActiveBackup(unittest.TestCase):
    def test_active(self):
        for wal in (False, True):
            with self.subTest(wal=wal), workspace() as repo:
                exercise(repo, wal)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
