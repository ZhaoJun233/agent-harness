"""Only generated Lockbay/<random UUID>/ entries. No vault listing or fixture secrets on disk."""

import io
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager, redirect_stderr
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from current_audit import records
from current_budget import COMMAND, create, hook, pool, row, terminal
from current_budget_restart import workspace
from current_metering import Gateway, WARNING, runner, task
from local_daemon import ROOT, daemon, process, until

sys.path.insert(0, str(ROOT / 'scripts'))
from lockbay_credentials import Keys, Unavailable, open_store, private_pipe
from lockbay_gateway import ManagedGateway, Meter

CAPS = dict(attempt=1, tokens=True, runner_sha256=runner(), currency='USD')
CONTROL = '/api/usage/gateway'


def pair():
    return Keys(secrets.token_hex(32).encode(), secrets.token_hex(32).encode())


def inject(store, keys):
    reader, writer = os.pipe()
    with os.fdopen(reader, 'rb') as source:
        with os.fdopen(writer, 'wb') as dest:
            dest.write(keys.provider + b'\n' + keys.bootstrap + b'\n')
        return store.inject(source)


def absent(store, version):
    for name in store._names(version):
        try:
            store._read(name)
        except Unavailable as err:
            assert str(err) == 'missing'
        else:
            raise AssertionError('temporary entry still present')


@contextmanager
def temporary_vault():
    instance = uuid4()
    store = open_store(instance, 'system', desktop=True)
    print('isolated prefix', store._prefix)
    with ExitStack() as cleanup:
        def provision(keys):
            version = inject(store, keys)
            cleanup.callback(absent, store, version)
            cleanup.callback(store.revoke, version)
            assert open_store(instance, 'system', desktop=True).read(version) == keys
            return version
        yield store, provision


class Authority:
    def __init__(self, repo, keys):
        self.outbox = repo.parent / 'receipts.db'
        self.keys = keys
        self.steps = []
        with closing(sqlite3.connect(self.outbox)) as db:
            db.execute('CREATE TABLE bills(ws,task,id PRIMARY KEY,tokens,delivered)')

    def validate(self, keys):
        return self.keys == keys

    def save(self):
        self.steps.append('save')
        with closing(sqlite3.connect(self.outbox)) as db:
            return db.execute('PRAGMA integrity_check').fetchone() == ('ok',)

    def revoke(self, previous):
        self.steps.append('revoke')
        return True

    def call(self, provider, target, request_id, payload):
        assert provider == self.keys.provider and payload == 'local'
        with closing(sqlite3.connect(self.outbox)) as db, db:
            db.execute('INSERT INTO bills VALUES (?,?,?,?,0)', (*target, request_id, 3))
        return dict(request_id=request_id, tokens=3, cost=dict(currency='USD', minor=2))

    def confirm(self, target, request_id):
        with closing(sqlite3.connect(self.outbox)) as db, db:
            db.execute('UPDATE bills SET delivered=1 WHERE ws=? AND task=? AND id=?', (*target, request_id))

    def replay(self, settle):
        self.steps.append('replay')
        with closing(sqlite3.connect(self.outbox)) as db:
            rows = db.execute('SELECT ws,task,id,tokens FROM bills WHERE delivered=0').fetchall()
        for ws, key, request, tokens in rows:
            receipt = dict(request_id=request, tokens=tokens, cost=dict(currency='USD', minor=2))
            for _ in range(2):
                if not settle((ws, key), receipt):
                    return False
            self.confirm((ws, key), request)
        return True


class Host(ExitStack):
    def __init__(self, repo):
        super().__init__()
        self.repo = repo
        self.logs = []
        self.meter = None

    def launch(self):
        self.close()
        key = secrets.token_hex(32)
        owner = self.enter_context(process([sys.executable, '-c', 'input()'], stdin=subprocess.PIPE))
        server, api, base = self.enter_context(daemon(self.repo, owner.pid, restart=self.meter is not None,
                                                      meter_key=key, managed=True))
        def stop():
            owner.stdin.write(b'\n')
            owner.stdin.close()
            assert owner.wait(timeout=5) == server.wait(timeout=12) == 0
            self.logs.extend(server.stderr.read().decode().splitlines())
            assert set(self.logs) <= {WARNING, 'lockbay: gateway handshake failed'}
        self.callback(stop)
        self.ctx = (self.repo.parent, api, base)
        self.headers = {'Authorization': 'Bearer ' + key, 'X-Lockbay-Client': 'usage-gateway'}
        self.meter = Meter(api.base_url.port, key)
        return self.meter

    def live(self, gateway):
        ctx = self.ctx
        gate = Gateway(ctx, self.headers, task(ctx, tokens=20))
        target = (ctx[2].split('/')[-1], gate.key)
        self.enter_context(pool(ctx, seconds=60))
        until(lambda: row(ctx, gate.key)['worktree_path'], 40)
        assert gateway.heartbeat(target, **CAPS)
        gate.tree()
        return gate, target


class Credentials(unittest.TestCase):
    def test_inflight_failure_blocks_rotation(self):
        with workspace() as repo, Host(repo) as host, ThreadPoolExecutor(max_workers=2) as worker:
            driver = Authority(repo, pair())
            store = open_store(uuid4(), 'pipe')
            gateway = ManagedGateway(host.launch(), driver, store)
            gateway.start(inject(store, driver.keys))
            gate, target = host.live(gateway)
            entered, finish = threading.Event(), threading.Event()
            def delayed(*args):
                entered.set()
                assert finish.wait(timeout=12)
                raise RuntimeError('service failure')
            with patch.object(driver, 'call', delayed):
                call = worker.submit(gateway.forward, target, 1, 'busy', 'local')
                assert entered.wait(timeout=5)
                rotate = worker.submit(gateway.rotate, lambda: inject(store, pair()), host.launch)
                try:
                    until(lambda: not gate.status()['online'])
                    assert not rotate.done() and not gateway.forward(target, 1, 'blocked', 'local')
                finally:
                    finish.set()
                with self.assertRaisesRegex(Unavailable, '^reconcile$'):
                    call.result(timeout=5)
                with self.assertRaisesRegex(Unavailable, '^save$'):
                    rotate.result(timeout=5)
            assert gate.status()['paused'] and gate.status()['missing_tokens'] == 1
            assert driver.steps == ['replay']
            print('rotation waited for in-flight failure, preserved pending ID and did not reactivate')

    def test_managed_control(self):
        with workspace() as repo, Host(repo) as host:
            meter = host.launch()
            _, api, _ = host.ctx
            gate = Gateway(host.ctx, host.headers, task(host.ctx, tokens=9))
            gate.send('heartbeat', 409, **CAPS)
            assert api.post(CONTROL, json={'action': 'handshake'}).status_code == 401
            headers = dict(host.headers, Origin='http://127.0.0.1:5173')
            assert api.post(CONTROL, headers=headers, json={'action': 'handshake'}).status_code == 403
            response = api.post(CONTROL, headers=host.headers, json={'action': 'handshake'}).raise_for_status()
            assert response.headers['cache-control'] == 'no-store'
            challenge = response.json()['challenge']
            with self.assertRaisesRegex(Unavailable, '^handshake$'):
                meter.control('activate', challenge='invalid')
            with self.assertRaisesRegex(Unavailable, '^handshake$'):
                meter.control('activate', challenge=challenge)
            assert meter.control('pause') == {'paused': True}
            assert meter.control('pause') == {'paused': True}
            print('desktop 401, origin 403, wrong and delayed challenge 409, idempotent pause')

    def test_rotation_failures(self):
        with workspace() as repo, Host(repo) as host:
            driver = Authority(repo, pair())
            store = open_store(uuid4(), 'pipe')
            for fault in ('disabled', 'store', 'save', 'verification', 'restart', 'revoke', 'reconcile'):
                with self.subTest(fault=fault), redirect_stderr(io.StringIO()) as log, ExitStack() as stack:
                    old = inject(store, driver.keys)
                    def source():
                        if fault in ('disabled', 'store'):
                            raise Unavailable(fault)
                        return store
                    gateway = ManagedGateway(host.launch(), driver, source)
                    def provision():
                        candidate = pair()
                        if fault != 'verification':
                            driver.keys = candidate
                        return inject(store, candidate)
                    with self.assertRaisesRegex(Unavailable, '^' + fault + '$'):
                        gateway.start(old)
                        if fault in ('save', 'revoke', 'reconcile'):
                            method = 'replay' if fault == 'reconcile' else fault
                            stack.enter_context(patch.object(driver, method, return_value=False))
                        gateway.rotate(provision, (lambda: host.meter) if fault == 'restart' else host.launch)
                    assert not gateway.heartbeat(('ws', 'key'), **CAPS)
                    with self.assertRaisesRegex(Unavailable, '^handshake$'):
                        host.meter.control('handshake')
                    assert log.getvalue() == 'lockbay: gateway paused ' + fault + '\n'
                    print(fault, 'paused, no reactivation, category only')

    @unittest.skipUnless(sys.platform == 'win32', 'requires Windows Credential Manager')
    def test_windows_cleanup_on_error(self):
        with self.assertRaisesRegex(RuntimeError, '^injected$'), temporary_vault() as (store, provision):
            version = provision(pair())
            raise RuntimeError('injected')
        absent(store, version)
        print('both temporary Windows entries verified absent after exception')

    def test_default_and_pipe_boundary(self):
        instance = uuid4()
        keys = pair()
        store = open_store(instance, 'pipe')
        with patch.dict(os.environ, OPENAI_API_KEY='dummy', LOCKBAY_GATEWAY_KEY='dummy'), \
                patch.object(sys, 'argv', ['gateway', '--provider-key', 'dummy']), tempfile.TemporaryFile() as file:
            with self.assertRaisesRegex(Unavailable, '^disabled$'):
                open_store(instance)
            with self.assertRaisesRegex(Unavailable, '^pipe$'):
                private_pipe(file)
            with self.assertRaisesRegex(Unavailable, '^pipe$'):
                store.inject(file)
        for platform in ('linux', 'darwin'):
            with patch.object(sys, 'platform', platform), self.assertRaisesRegex(Unavailable, '^unsupported$'):
                open_store(instance, 'system', desktop=True)
        with patch.object(sys, 'platform', 'win32'), self.assertRaisesRegex(Unavailable, '^disabled$'):
            open_store(instance, 'system')
        version = inject(store, keys)
        assert store.read(version) == keys
        store.revoke(version)
        with self.assertRaisesRegex(Unavailable, '^missing$'):
            store.read(version)
        print('ambient sources ignored, file rejected, private pipe accepted, unsupported platforms explicit')

    @unittest.skipUnless(sys.platform == 'win32', 'requires Windows Credential Manager')
    def test_windows_rotation(self):
        with workspace() as repo, temporary_vault() as (store, provision), Host(repo) as host:
            driver = Authority(repo, pair())
            old = provision(driver.keys)
            gateway = ManagedGateway(host.launch(), driver, store)
            gateway.start(old)
            gate, target = host.live(gateway)
            assert gateway.forward(target, 1, 'first', 'local')
            assert not gateway.forward(target, 1, 'first', 'local')
            gate.send('begin', request_id='owed', attempt=1)
            driver.call(driver.keys.provider, target, 'owed', 'local')
            assert gate.status()['missing_tokens'] == 1
            def provision_next():
                assert not gate.status()['online']
                gate.send('heartbeat', 409, **CAPS)
                driver.steps.append('provision')
                driver.keys = pair()
                return provision(driver.keys)
            def restart():
                driver.steps.append('restart')
                return host.launch()
            new = gateway.rotate(provision_next, restart)
            assert driver.steps == ['replay', 'save', 'provision', 'restart', 'revoke', 'replay']
            absent(store, old)
            assert store.read(new) == driver.keys
            Gateway(host.ctx, gate.headers, gate.key).send('settle', 401, request_id='owed', tokens=3)
            result = Gateway(host.ctx, host.headers, gate.key)
            assert result.status()['tokens'] == 6 and result.status()['costs'] == {'USD': 4}
            assert result.status()['requests'] == 2 and not result.status()['missing_tokens']
            result.send('settle', 409, request_id='owed', tokens=7)
            next_gate, next_target = host.live(gateway)
            assert gateway.forward(next_target, 1, 'fresh', 'local')
            store.revoke(new)
            with self.assertRaisesRegex(Unavailable, '^missing$'):
                gateway.forward(next_target, 1, 'blocked', 'local')
            assert next_gate.status()['paused'] and not next_gate.status()['online']
            next_gate.send('begin', 409, attempt=1, request_id='blocked')
            assert next_gate.status()['requests'] == 1
            print('Windows read/write, rotation', driver.steps, '2 requests, tokens=6 USD minor=4, stale=401')
        print('all four temporary Windows entries verified absent')

    def test_pipe_and_failure(self):
        with workspace() as repo, Host(repo) as host, redirect_stderr(io.StringIO()) as warnings:
            driver = Authority(repo, pair())
            store = open_store(uuid4(), 'pipe')
            gateway = ManagedGateway(host.launch(), driver, store)
            gateway.start(inject(store, driver.keys))
            gate, target = host.live(gateway)
            assert gateway.forward(target, 1, 'accepted', 'local')
            gate.send('begin', attempt=1, request_id='pending')
            _, api, base = host.ctx
            with ThreadPoolExecutor(max_workers=1) as worker:
                cwd = Path(row(host.ctx, gate.key)['worktree_path'])
                pending = worker.submit(api.send, hook(api, cwd, COMMAND))
                request, = until(lambda: api.get(base + '/approvals').raise_for_status().json())
                with patch.object(driver, 'validate', side_effect=ValueError(driver.keys.bootstrap)), \
                        self.assertRaisesRegex(Unavailable, '^operation$'):
                    gateway.heartbeat(target, **CAPS)
                assert warnings.getvalue() == 'lockbay: gateway paused operation\n'
                assert gate.status()['paused'] and not gate.status()['online']
                gate.send('heartbeat', 409, **CAPS)
                gate.send('begin', 409, request_id='denied', attempt=1)
                endpoint = base + '/approvals/' + request['request_id']
                assert api.post(endpoint, json={'approved': True}).status_code == 409
                api.post(endpoint, json={'approved': False}).raise_for_status()
                assert not pending.result(timeout=5).json()['allowed']
            assert gateway.settle(target, dict(request_id='pending', tokens=4))
            assert gate.status()['tokens'] == 7 and gate.status()['paused']
            assert api.post(base + '/agents/agent-1/kill').raise_for_status().json()['killed']
            assert terminal(host.ctx, gate.key)['status'] == 'FAILED'
            host.close()
            audit = repo.parent / 'state/audit.db'
            assert records(audit)
            for path in [audit, repo / '.harness/blackboard.db', driver.outbox]:
                assert all(k not in path.read_bytes() for k in (driver.keys.provider, driver.keys.bootstrap))
            print('pipe admission, immediate pause, deny, settle, stop and read preserved, audit/log redaction')

    def test_environment(self):
        names = ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'LOCKBAY_METER_KEY',
                 'LOCKBAY_TOKEN', 'HARNESS_TOKEN', 'GATEWAY_BOOTSTRAP', 'SSH_AUTH_SOCK', 'DATABASE_URL',
                 'PRIVATE_VALUE', 'NPM_TOKEN', 'GITHUB_TOKEN', 'HTTP_PROXY', 'CUSTOM_COOKIE']
        with workspace() as repo, patch.dict(os.environ, dict.fromkeys(names, 'synthetic')), Host(repo) as host:
            source = repo.parent / 'lb_budget.py'
            source.write_text(f'''import os, sys
from pathlib import Path
assert all(name not in os.environ for name in {names!r})
assert os.environ['PATH'] and os.environ['LOCKBAY_TASK_ID'] == os.environ['HARNESS_TASK_ID']
Path(__file__).with_suffix('.' + sys.argv[1]).touch()
''')
            host.launch()
            key = create(host.ctx, 'clean', verify=True)
            with pool(host.ctx, seconds=30):
                assert terminal(host.ctx, key)['status'] == 'COMPLETED'
            assert all(source.with_suffix('.' + phase).exists() for phase in ('main', 'verify'))
            print('real PTY main and verify excluded', len(names), 'variables each, task/paths retained')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    unittest.main(verbosity=2)
