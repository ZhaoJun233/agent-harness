"""Run after cargo build --locked --offline -p lockbay-daemon --bin lockbayd.

python -B tests/loopback/current_audit.py uses a disposable file-only checkout,
two real daemon processes and one real idle maintenance interval.
"""

import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import patch
from uuid import UUID, uuid4

from current_transport import hook
from local_daemon import ROOT, daemon, process, until

WARNING = 'lockbay: audit unavailable; authorization requires a successful audit write'
COMMAND = 'git -c color.ui=false status --short'
ACTION = 'git_config_override'
WEEK = 7 * 86_400_000


@contextmanager
def running(repo, restart=False):
    wait = [sys.executable, '-c', 'import sys; sys.stdin.read(1)']
    with process(wait, stdin=subprocess.PIPE) as parent:
        with daemon(repo, parent.pid, restart=restart) as (server, api, base):
            try:
                yield api, base
            finally:
                parent.stdin.close()
                assert parent.wait(timeout=5) == 0
                assert server.wait(timeout=12) == 0
                messages = server.stderr.read().decode().splitlines()
                print('daemon', server.pid, 'graceful exit=0, fixed warnings:', messages.count(WARNING))
                assert messages == [WARNING] * (3 if restart else 0), 'unexpected stderr'


def records(path):
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        rows = db.execute('SELECT * FROM events')
        assert [field[0] for field in rows.description] == [
            'utc_ms', 'event_id', 'correlation_id', 'action', 'result', 'reason_code', 'reuse_scope']
        return set(rows)


def seed(path, age):
    row = (time.time_ns() // 1_000_000 - age, uuid4().bytes, uuid4().bytes,
           'stop', 'stopped', 'kill', 'none')
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('INSERT INTO events VALUES(?,?,?,?,?,?,?)', row)
    return row


def chain(rows):
    assert len(rows) == 3 and len({row[1] for row in rows}) == 3
    correlation, = {row[2] for row in rows}
    assert UUID(bytes=correlation).version == 4
    assert all(UUID(bytes=row[1]).version == 4 and row[1] != correlation for row in rows)
    assert {row[3:] for row in rows} == {
        (ACTION, 'pending', 'requested', 'none'), (ACTION, 'approved', 'decision', 'task'),
        (ACTION, 'reused', 'worker', 'task')}
    times = {row[4]: row[0] for row in rows}
    assert times['pending'] <= times['approved'] <= times['reused']
    print('one new correlation: requested -> approved(task) -> worker reuse')
    return correlation


def schedule(api, base, title):
    body = dict(title=title, prompt=title, verify_cmd='git -c color.ui=false status --porcelain')
    task = api.post(base + '/tasks', json=body).raise_for_status().json()['task_id']
    config = dict(agent_ids=['agent-1'], preset_id='custom', custom_cmd=COMMAND, auto_fix=False)
    api.post(base + '/orchestrator/start', json=config).raise_for_status()
    try:
        pending = base + '/approvals'
        request, = until(lambda: api.get(pending).raise_for_status().json(), 30)
        assert request['task_id'] == task and request['command'] == COMMAND
        assert request['agent_id'] == 'agent-1' and request['action_type'] == ACTION
        reply = api.post(pending + '/' + request['request_id'],
                         json=dict(approved=True, allow_task_similar=True)).raise_for_status().json()
        assert reply['approved'] and reply['allow_task_similar']

        def completed():
            rows = api.get(base + '/tasks').raise_for_status().json()
            row, = [item for item in rows if item['task_id'] == task]
            assert row['status'] != 'FAILED'
            return row['status'] == 'COMPLETED'

        until(completed, 30)
        assert api.get(pending).raise_for_status().json() == []
    finally:
        api.post(base + '/orchestrator/stop').raise_for_status()


def fault(api, base, repo, path):
    agent = base + '/agents/agent-1'
    pending = base + '/approvals'
    (repo / 'idle.py').write_text('import time\ntime.sleep(45)\n', encoding='ascii')
    body = dict(preset_id='custom', custom_cmd='python -u idle.py', use_worktree=False)
    api.post(agent + '/start', json=body).raise_for_status()

    def slot():
        slots = api.get(base + '/agents').raise_for_status().json()['agents']
        return next(item for item in slots if item['agent_id'] == 'agent-1')

    until(lambda: slot()['pid'])
    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(api.send, hook(api, repo, COMMAND))
        request, = until(lambda: api.get(pending).raise_for_status().json())
        assert request['task_id'] is None and request['action_type'] == ACTION
        route = pending + '/' + request['request_id']
        with closing(sqlite3.connect(path)) as db:
            db.execute('BEGIN IMMEDIATE')
            failed = api.post(route, json={'approved': True})
            assert failed.status_code == 409 and failed.json() == {
                'code': 'CONFLICT', 'message': 'Audit unavailable; authorization not granted'}
            assert api.get(pending).raise_for_status().json() == [request] and not result.done()
            denial = api.post(route, json={'approved': False}).raise_for_status().json()
            assert denial['approved'] is False and not denial['allow_task_similar']
            assert result.result(timeout=5).raise_for_status().json()['allowed'] is False
            assert api.get(pending).raise_for_status().json() == []
            assert api.post(agent + '/kill').raise_for_status().json()['killed'] is True
            stopped = slot()
            assert stopped['status'] == 'STOPPED' and stopped['pid'] is None
            db.rollback()
    print('locked writer: 409, still pending, denied, hook false, stopped')


class AuditRestart(unittest.TestCase):
    def test_restart_and_recovery(self):
        with tempfile.TemporaryDirectory(prefix='lb-audit-') as home, patch.dict(os.environ, GIT_ALLOW_PROTOCOL='file'):
            repo = Path(home).resolve() / 'sample-repo'
            subprocess.run(['git', 'clone', '-q', '--depth=1', '--no-tags', ROOT.as_uri(), repo],
                           check=True, timeout=45)
            path = repo.parent / 'state' / 'audit.db'
            with running(repo) as (api, base):
                schedule(api, base, 'before-restart')
                first = records(path)
                old = chain(first)
            assert records(path) == first
            expired = seed(path, WEEK + 1)
            retained = seed(path, WEEK - 3_600_000)
            assert records(path) == first | {expired, retained}
            baseline = first | {retained}
            with running(repo, restart=True) as (api, base):
                assert records(path) == baseline
                assert api.get(base + '/approvals').raise_for_status().json() == []
                print('startup: old chain identical, expired removed, younger retained, no pending')
                fault(api, base, repo, path)
                orphan, = records(path) - baseline
                assert orphan[3:] == (ACTION, 'pending', 'requested', 'none')
                assert orphan[2] != old
                before = baseline | {orphan}
                schedule(api, base, 'after-restart')
                final = records(path)
                assert before <= final and chain(final - before) not in (old, orphan[2])
                print('fresh approval required, recovered writes, no failed decisions or stop backfilled')
                start = time.monotonic()
                marker = seed(path, WEEK - 5_000)
                assert records(path) == final | {marker}
                time.sleep(62)
                assert records(path) == final
                print('idle cleanup without API writes, elapsed seconds:', round(time.monotonic() - start, 2))
            assert records(path) == final


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
