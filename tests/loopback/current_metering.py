"""Run with python -B tests/loopback/current_metering.py after building lockbayd offline."""

import hashlib
import secrets
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import psutil

from current_budget import COMMAND, COMMAND_LINE, hook, pool, row, terminal
from current_budget_restart import workspace
from local_daemon import daemon, process, until

WARNING = 'lockbay: Trusted usage unavailable; new calls paused'
COST = dict(currency='USD', minor=7)


def runner():
    digest = hashlib.sha256()
    for value in ['custom', COMMAND_LINE + 'main', '']:
        data = value.encode()
        digest.update(len(data).to_bytes(8, 'big') + data)
    return digest.hexdigest()


@contextmanager
def instance(repo, restart=False, enabled=True):
    key = secrets.token_hex(32) if enabled else None
    with process([sys.executable, '-c', 'input()'], stdin=subprocess.PIPE) as owner:
        with daemon(repo, owner.pid, restart=restart, meter_key=key) as (server, api, base):
            headers = {'Authorization': f'Bearer {key}', 'X-Lockbay-Client': 'usage-gateway'}
            try:
                yield (repo.parent, api, base), headers
            finally:
                owner.stdin.write(b'\n')
                owner.stdin.close()
                assert owner.wait(timeout=5) == 0
                assert server.wait(timeout=12) == 0
                messages = server.stderr.read().decode().splitlines()
                assert all(message == WARNING for message in messages)
                print('graceful exit=0, fixed warnings', len(messages))
                if sys.exc_info()[0] is None and not restart:
                    assert messages


def task(ctx, mode='main', **limits):
    home, api, base = ctx
    body = dict(title='test', prompt='synthetic')
    if limits:
        body['usage_limits'] = limits
    key = api.post(base + '/tasks', json=body).raise_for_status().json()['task_id']
    (home / key).write_text(mode)
    return key


class Gateway:
    def __init__(self, ctx, headers, key):
        self.ctx, self.headers, self.key = ctx, headers, key
        self.home, self.api, self.base = ctx
        self.url = self.base + '/tasks/' + key + '/usage'

    def send(self, event, code=200, **values):
        reply = self.api.post(self.url + '/events', headers=self.headers, json=dict(event=event, **values))
        assert reply.status_code == code, (event, reply.status_code, reply.text)
        return reply.json()

    def status(self):
        response = self.api.get(self.url).raise_for_status()
        assert response.headers['cache-control'] == 'no-store'
        return response.json()

    def ready(self, attempt=1):
        until(lambda: row(self.ctx, self.key)['worktree_path'], 30)
        return self.send('heartbeat', attempt=attempt, runner_sha256=runner(), tokens=True, currency='USD')

    def tree(self):
        marker = self.home / (self.key + '.pid')
        until(lambda: marker.exists() and marker.stat().st_size, 30)
        root = next(item['pid'] for item in self.api.get(self.base + '/agents').json()['agents']
                    if item['current_task_id'] == self.key)
        processes = [psutil.Process(int(marker.read_text()))]
        while processes[-1].pid != root:
            processes.append(processes[-1].parent())
        assert len(processes) >= 2 and all(proc.is_running() for proc in processes)
        return processes

    def exhausted(self, processes, attempt=1):
        result = terminal(self.ctx, self.key)
        assert result['summary_result'] == 'Task budget exhausted' and result['status'] == 'FAILED'
        assert result['attempt_count'] == attempt and result['snapshot_commit'] is None
        assert all(not proc.is_running() for proc in processes)
        calls = (self.home / (self.key + '.calls')).read_text().splitlines()
        assert calls == ['main'] * attempt
        print('FAILED, no automatic retry, reaped', len(processes), 'attempt', attempt, self.status())


class UsageTests(unittest.TestCase):
    def test_unmetered_and_unsupported(self):
        with workspace() as repo, instance(repo, enabled=False) as (ctx, headers):
            home, api, base = ctx
            for invalid in [{'tokens': -1}, {'tokens': 1.5}, {'cost': ['USD', 10]}, [1, COST],
                            {'cost': {'minor': 1}}, {'tokens': True}, {'token': 1}]:
                body = dict(title='bad', prompt='bad', usage_limits=invalid)
                assert api.post(base + '/tasks', json=body).status_code == 400
            assert api.get(base + '/tasks').raise_for_status().json() == []
            program = home / 'lb_budget.py'
            with program.open('a') as code:
                code.write('print(\'{"event":"settle","tokens":123,"cost":{"currency":"USD","minor":9}}\')\n')
            plain = Gateway(ctx, headers, task(ctx, 'normal'))
            missing = Gateway(ctx, headers, task(ctx, tokens=1))
            with pool(ctx, seconds=20):
                result = terminal(ctx, plain.key)
                assert result['status'] == 'COMPLETED' and '123' in result['summary_result']
                info = plain.status()
                assert info['tokens'] is None and not info['costs'] and not info['paused']
                until(lambda: row(ctx, missing.key)['worktree_path'], 30)
                assert missing.status()['paused'] and not (home / (missing.key + '.calls')).exists()
                missing.send('heartbeat', 401, attempt=1, tokens=True, runner_sha256=runner())
                assert api.post(base + '/agents/agent-1/kill').raise_for_status().json()['killed']
                assert terminal(ctx, missing.key)['status'] == 'FAILED'
                print('malformed limits rejected, PTY ignored, unsupported source blocked; manual stop available')

    def test_approval_partial_and_exhaustion(self):
        with workspace() as repo, instance(repo) as (ctx, headers):
            _, api, base = ctx
            gate = Gateway(ctx, headers, task(ctx, tokens=10, cost=COST))
            assert api.post(gate.url + '/events', json={}).status_code == 401
            with pool(ctx, seconds=30), ThreadPoolExecutor(max_workers=4) as workers:
                until(lambda: row(ctx, gate.key)['worktree_path'], 30)
                gate.send('heartbeat', 409, attempt=1, tokens=True, runner_sha256=runner())
                assert gate.status()['paused']
                assert gate.ready()['online']
                processes = gate.tree()
                gate.send('begin', attempt=1, request_id='first')
                cwd = Path(row(ctx, gate.key)['worktree_path'])
                check = workers.submit(api.send, hook(api, cwd, COMMAND))
                pending = base + '/approvals'
                request, = until(lambda: api.get(pending).raise_for_status().json())
                assert row(ctx, gate.key)['status'] == 'WAITING_APPROVAL'
                partial = gate.send('settle', request_id='first', tokens=4)
                assert partial['tokens'] == 4 and partial['paused'] and partial['missing_cost'] == 1
                gate.send('begin', 409, attempt=1, request_id='later')
                approve = pending + '/' + request['request_id']
                assert api.post(approve, json={'approved': True}).status_code == 409
                api.post(approve, json={'approved': False}).raise_for_status()
                assert not check.result(timeout=5).raise_for_status().json()['allowed']
                gate.send('settle', 409, request_id='first', cost=dict(currency='CNY', minor=1))
                gate.send('settle', request_id='first', cost=dict(currency='USD', minor=1))
                gate.send('begin', 409, attempt=1, request_id='first')
                gate.send('begin', attempt=1, request_id='second')
                next_check = workers.submit(api.send, hook(api, cwd, COMMAND))
                until(lambda: row(ctx, gate.key)['status'] == 'WAITING_APPROVAL')
                futures = [workers.submit(gate.send, 'settle', request_id='second', tokens=6,
                                          cost=dict(currency='USD', minor=0)) for _ in range(4)]
                assert all(future.result()['tokens'] == 10 for future in futures)
                assert not next_check.result(timeout=5).raise_for_status().json()['allowed']
                gate.exhausted(processes)

    def test_channel_expiry_retry_and_restart(self):
        with workspace() as repo:
            with instance(repo) as (ctx, headers):
                home, api, base = ctx
                key = task(ctx, cost=COST)
                gate = Gateway(ctx, headers, key)
                with pool(ctx, seconds=30):
                    gate.ready()
                    gate.tree()
                    until(lambda: not gate.status()['online'])
                    assert gate.status()['paused']
                    gate.send('begin', 409, attempt=1, request_id='offline')
                    gate.ready()
                    gate.send('begin', attempt=1, request_id='late')
                    api.post(base + '/agents/agent-1/kill').raise_for_status()
                    assert terminal(ctx, key)['status'] == 'FAILED'
                    other = Gateway(ctx, headers, task(ctx, 'normal'))
                    assert terminal(ctx, other.key)['status'] == 'COMPLETED'
                    other.send('settle', 409, request_id='late', cost=COST)
                    assert other.status()['requests'] == 0
            with instance(repo, restart=True) as (ctx, headers):
                home, api, base = ctx
                gate = Gateway(ctx, headers, key)
                api.post(base + '/tasks/' + key + '/retry', json={}).raise_for_status()
                with pool(ctx, seconds=30):
                    assert gate.ready(2)['paused']
                    assert len((home / (key + '.calls')).read_text().splitlines()) == 1
                    (home / (key + '.pid')).unlink()
                    report = dict(request_id='late', tokens=3, cost=dict(currency='USD', minor=2))
                    gate.send('settle', **report)
                    processes = gate.tree()
                    gate.send('begin', 409, attempt=1, request_id='stale')
                    gate.send('begin', attempt=2, request_id='next')
                    gate.send('settle', request_id='next', tokens=8, cost=dict(currency='USD', minor=5))
                    gate.exhausted(processes, 2)
            with instance(repo, restart=True) as (ctx, headers):
                gate = Gateway(ctx, headers, key)
                assert gate.send('settle', **report) == gate.status()
                assert gate.status()['costs'] == {'USD': 7} and gate.status()['tokens'] == 11
                rows = ctx[1].get(gate.url + '/requests').raise_for_status()
                assert rows.headers['cache-control'] == 'no-store'
                assert rows.json() == [dict(attempt=1, **report), dict(attempt=2, request_id='next',
                                       tokens=8, cost=dict(currency='USD', minor=5))]
                assert ctx[1].get(gate.url + '/requests?offset=1').raise_for_status().json() == rows.json()[1:]
                gate.send('settle', 409, request_id='late', tokens=4)
                print('restart replay, receipts, pagination and conflict checked')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
