"""Kill a trusted launcher mid-rotation. A separate owner supervises only disposable daemons."""

import io
import json
import os
import sqlite3
import subprocess
import sys
import unittest
from contextlib import ExitStack, closing, contextmanager, redirect_stderr
from pathlib import Path
from uuid import UUID

from current_budget import pool
from current_budget_restart import workspace
from current_credentials import Authority, CAPS, Host, Keys, Meter, Unavailable, absent, open_store, pair
from current_metering import Gateway, task
from local_daemon import process
from lockbay_launcher import coordinator


@contextmanager
def pipe(keys):
    reader, writer = os.pipe()
    with os.fdopen(reader, 'rb') as stream:
        with os.fdopen(writer, 'wb') as out:
            out.write(keys.provider + b'\n' + keys.bootstrap + b'\n')
        yield stream


def receive():
    return json.loads(sys.stdin.buffer.readline())


def send(child, data):
    child.stdin.write(json.dumps(data).encode() + b'\n')
    child.stdin.flush()


class Local(Authority):
    def __init__(self, repo, keys, fail=False):
        self.outbox = repo.parent / 'receipts.db'
        self.keys = keys
        self.steps = []
        self.fail = fail

    def revoke(self, previous):
        self.steps.append(('revoke', previous))
        return not self.fail

    def confirm(self, target, request_id):
        self.steps.append(('confirm', request_id))
        super().confirm(target, request_id)


def crash(repo, stage):
    old, new, meter = receive()
    driver = Local(repo, Keys(*(k.encode() for k in old)))
    with coordinator(repo.parent / 'private', driver) as launch:
        if stage == 'replay':
            driver.keys = Keys(*(k.encode() for k in new))
            def interrupt(target, request_id):
                assert launch.phase == 'replay' and request_id == 'owed'
                os._exit(73)
            driver.confirm = interrupt
            launch.start(Meter(*meter))
            raise AssertionError('missing unconfirmed receipt')
        gateway = launch.start(Meter(*meter))
        print('live', flush=True)
        target = tuple(receive())
        assert gateway.heartbeat(target, **CAPS)
        assert gateway.forward(target, 1, 'first', 'local')
        assert gateway._meter.event(target, dict(event='begin', attempt=1, request_id='owed'))
        receipt = driver.call(driver.keys.provider, target, 'owed', 'local')
        launch.record(target, receipt)
        driver.keys = Keys(*(k.encode() for k in new))
        def restart():
            print('restart', flush=True)
            return Meter(*receive())
        def validate(keys):
            assert driver.keys == keys
            if stage == 'reserved':
                os._exit(71)
            return True
        def revoke(previous):
            assert previous == launch.current and launch.phase == 'revoke'
            os._exit(72)
        driver.revoke = revoke
        # The validation callback is bound at start. Interrupt just after readback instead.
        if stage == 'reserved':
            original = launch._store.read
            launch._store.read = lambda version: validate(original(version))
        with pipe(driver.keys) as stream:
            launch.rotate(stream, restart)
        raise AssertionError('crash was not reached')


def inspect(folder, instance):
    with closing(sqlite3.connect((folder / 'launcher.db').as_uri() + '?mode=ro', uri=True)) as db:
        assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
        (owner, current, candidate, phase), = db.execute('SELECT * FROM state')
        assert owner == instance.hex
        return phase, UUID(current), candidate and UUID(candidate), db.execute('SELECT * FROM pending').fetchall()


def versions(keys):
    return [k.decode() for k in (keys.provider, keys.bootstrap)]


def reject_damaged_state(folder, driver, vault, version, keys):
    path = folder / 'launcher.db'
    original = path.read_bytes()
    for label, damage in (('half-write', original[:128]), ('schema-loss', 'missing'), ('schema-weakened', 'weakened')):
        try:
            if damage == 'missing':
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute('DROP TABLE pending')
            elif damage == 'weakened':
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute('DROP TABLE pending')
                    db.execute('CREATE TABLE pending(ws TEXT, task TEXT, id TEXT, tokens INTEGER, '
                               'currency TEXT, minor INTEGER) STRICT')
            else:
                path.write_bytes(damage)
            warnings = io.StringIO()
            with redirect_stderr(warnings), unittest.TestCase().assertRaisesRegex(Unavailable, '^state$'):
                with coordinator(folder, driver):
                    raise AssertionError('damaged launcher state opened')
            assert warnings.getvalue() == 'lockbay: gateway paused state\n'
            assert vault.read(version) == keys
            print(label, 'rejected as state, paused warning only, credential retained')
        finally:
            path.write_bytes(original)


def exercise(repo, stage):
    folder = repo.parent / 'private'
    old, new = pair(), pair()
    driver = Authority(repo, old)
    with ExitStack() as cleanup, Host(repo) as host:
        with coordinator(folder, driver, create=True) as initial:
            instance = initial.instance
            vault = open_store(instance, 'system', desktop=True)
            print('disposable prefix', vault._prefix)
            def clear():
                with closing(sqlite3.connect(folder / 'launcher.db')) as db:
                    owner, current, candidate = db.execute('SELECT instance,current,candidate FROM state').fetchone()
                    assert owner == instance.hex
                for version in set(known + [UUID(v) for v in (current, candidate) if v]):
                    vault.revoke(version)
                    absent(vault, version)
                    print('two entries verified absent', version.hex)
            known = []
            cleanup.callback(clear)
            with pipe(old) as stream:
                initial.start(host.launch(), initial=stream)
            first = initial.current
            known.append(first)
            assert vault.read(first) == old
            with redirect_stderr(io.StringIO()), unittest.TestCase().assertRaises(Unavailable):
                with coordinator(folder, driver):
                    raise AssertionError('second coordinator acquired lock')
        reject_damaged_state(folder, driver, vault, first, old)
        meter = host.launch()
        args = [sys.executable, '-B', __file__, repo, stage]
        with process(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            send(child, [versions(old), versions(new), [meter.port, meter.key]])
            assert child.stdout.readline().strip() == b'live'
            key = task(host.ctx, tokens=20, cost=dict(currency='USD', minor=20))
            gate = Gateway(host.ctx, host.headers, key)
            host.enter_context(pool(host.ctx, seconds=60))
            gate.ready()
            gate.tree()
            target = (host.ctx[2].split('/')[-1], key)
            send(child, target)
            if stage == 'revoke':
                assert child.stdout.readline().strip() == b'restart'
                meter = host.launch()
                send(child, [meter.port, meter.key])
            code = child.wait(timeout=20)
            assert code == (71 if stage == 'reserved' else 72) and not child.stderr.read()
            print('launcher pid', child.pid, 'exit', code)
        phase, current, candidate, pending = inspect(folder, instance)
        known.append(candidate)
        assert phase == stage and current == first and vault.read(candidate) == new and vault.read(first) == old
        assert pending == [(*target, 'owed', 3, 'USD', 2)]
        assert all(value.encode() not in (folder / 'launcher.db').read_bytes() for value in versions(old)+versions(new))
        blocked = Gateway(host.ctx, host.headers, key)
        blocked.send('heartbeat', 409, **CAPS)
        assert blocked.status()['missing_tokens'] == 1
        active, retired, expected = (first, candidate, old) if stage == 'reserved' else (candidate, first, new)
        if stage == 'revoke':
            refusing = Local(repo, new, fail=True)
            with coordinator(folder, refusing) as recovery, redirect_stderr(io.StringIO()) as warnings:
                with unittest.TestCase().assertRaisesRegex(Unavailable, '^revoke$'):
                    recovery.start(host.launch())
                assert warnings.getvalue() == 'lockbay: gateway paused revoke\n'
                blocked = Gateway(host.ctx, host.headers, key)
                blocked.send('heartbeat', 409, **CAPS)
                blocked.send('begin', 409, attempt=1, request_id='blocked')
                assert blocked.status()['paused'] and inspect(folder, instance) == (phase, current, candidate, pending)
                assert vault.read(first) == old and refusing.steps == [('revoke', first)]
                print('revocation refused, category only, both versions and receipt retained, 409')
            meter = host.launch()
            with process([*args[:-1], 'replay'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE) as child:
                send(child, [versions(old), versions(new), [meter.port, meter.key]])
                assert child.wait(timeout=20) == 73 and not child.stderr.read()
                print('launcher pid', child.pid, 'exit 73 after settlement, before confirmation')
            absent(vault, first)
            assert inspect(folder, instance) == ('replay', candidate, None, pending)
            blocked = Gateway(host.ctx, host.headers, key)
            assert blocked.status()['tokens'] == 6
            blocked.send('heartbeat', 409, **CAPS)
        driver = Local(repo, expected)
        with coordinator(folder, driver) as recovery:
            gateway = recovery.start(host.launch())
            revocations = [('revoke', retired)] if stage == 'reserved' else []
            assert driver.steps == revocations + [('confirm', 'owed'), 'replay']
            absent(vault, retired)
            assert vault.read(active) == expected and inspect(folder, instance) == ('active', active, None, [])
            result = Gateway(host.ctx, host.headers, key)
            for _ in range(2):
                result.send('settle', request_id='owed', tokens=3, cost=dict(currency='USD', minor=2))
            result.send('settle', 409, request_id='owed', tokens=7)
            ledger = result.status()
            assert ledger['requests'] == 2 and ledger['tokens'] == 6 and ledger['costs'] == {'USD': 4}
            assert not ledger['missing_tokens'] and not ledger['missing_cost']
            _, fresh = host.live(gateway)
            assert gateway.forward(fresh, 1, 'fresh', 'local')
            print(phase, 'reconciled, 2 original IDs, 6 tokens, USD minor 4, fresh admitted')


@unittest.skipUnless(sys.platform == 'win32', 'Windows Credential Manager required')
class Recovery(unittest.TestCase):
    def test_crashes(self):
        for stage in ('reserved', 'revoke'):
            with self.subTest(stage=stage), workspace() as repo:
                exercise(repo, stage)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    if len(sys.argv) == 3:
        crash(Path(sys.argv[1]), sys.argv[2])
    else:
        unittest.main(verbosity=2)
