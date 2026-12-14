"""Opt-in trusted launcher. Keep this directory private and outside every workspace."""

import sqlite3
import sys
import threading
import re
from contextlib import ExitStack, closing, contextmanager
from uuid import UUID, uuid4

if __package__:
    from .lockbay_backup import lock, regular
    from .lockbay_credentials import Unavailable, open_store
    from .lockbay_gateway import ManagedGateway
else:
    from lockbay_backup import lock, regular
    from lockbay_credentials import Unavailable, open_store
    from lockbay_gateway import ManagedGateway


@contextmanager
def coordinator(folder, driver, *, create=False):
    """Acquire before launching a daemon. Only explicit creation allocates a new instance."""
    with ExitStack() as stack:
        try:
            if create:
                folder.mkdir(mode=0o700)
                (folder / 'owner.lock').touch(mode=0o600, exist_ok=False)
            if folder.is_symlink() or folder.is_junction():
                raise Unavailable('state')
            lock(stack, folder / 'owner.lock')
            path = folder / 'launcher.db'
            if create:
                path.touch(mode=0o600, exist_ok=False)
            regular(path)
            db = stack.enter_context(closing(sqlite3.connect(path.resolve().as_uri() + '?mode=rw',
                                                             uri=True, check_same_thread=False)))
            db.execute('PRAGMA trusted_schema=OFF')
            db.execute('PRAGMA synchronous=FULL')
            if create:
                with db:
                    db.execute('CREATE TABLE state(instance TEXT, current TEXT, candidate TEXT, phase TEXT) STRICT')
                    db.execute('CREATE TABLE pending(ws TEXT, task TEXT, id TEXT, tokens INTEGER, currency TEXT, '
                               'minor INTEGER, PRIMARY KEY(ws,id)) STRICT')
                    db.execute("INSERT INTO state VALUES(?, NULL, NULL, 'empty')", (uuid4().hex,))
            _validate(db)
            launcher = Launcher(db, driver)
        except Exception:
            print('lockbay: gateway paused state', file=sys.stderr)
            raise Unavailable('state') from None
        yield launcher


def _validate(db):
    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
        raise Unavailable('state')
    tables = db.execute("SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").fetchall()
    if set(tables) != {('state', 'table'), ('pending', 'table')}:
        raise Unavailable('state')
    expected = {
        'state': ('instance TEXT, current TEXT, candidate TEXT, phase TEXT',
                  ['instance', 'current', 'candidate', 'phase']),
        'pending': ('ws TEXT, task TEXT, id TEXT, tokens INTEGER, currency TEXT, minor INTEGER, '
                    'PRIMARY KEY(ws,id)', ['ws', 'task', 'id', 'tokens', 'currency', 'minor']),
    }
    schema = dict(db.execute("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"))
    if any([row[1] for row in db.execute(f'PRAGMA table_info({name})')] != fields
           or re.sub(r'\s+', '', schema.get(name, '')).lower() !=
           re.sub(r'\s+', '', f'CREATE TABLE {name}({definition}) STRICT').lower()
           for name, (definition, fields) in expected.items()):
        raise Unavailable('state')
    if db.execute('SELECT count(*) FROM state').fetchone() != (1,):
        raise Unavailable('state')


def _id(text):
    if text is None:
        return None
    value = UUID(hex=text)
    if value.version != 4 or value.hex != text:
        raise Unavailable('state')
    return value


class Launcher:
    def __init__(self, db, driver):
        self._db = db
        self._driver = driver
        self._lock = threading.RLock()
        self._gateway = None
        (instance, current, candidate, phase), = db.execute('SELECT * FROM state')
        self.instance, self.current, self.candidate = map(_id, (instance, current, candidate))
        self.phase = phase
        shape = (current is not None, candidate is not None)
        if not self.instance or (candidate and current == candidate) or shape not in {
            'empty': [(False, False)], 'reserved': [(False, True), (True, True)],
            'active': [(True, False)], 'saved': [(True, False)], 'switch': [(True, True)], 'revoke': [(True, True)],
            'remove': [(True, True)], 'replay': [(True, False)],
        }.get(phase, []):
            raise Unavailable('state')

    def _write(self, phase, current, candidate=None):
        with self._lock, self._db:
            self._db.execute('UPDATE state SET current=?,candidate=?,phase=?',
                             (current and current.hex, candidate and candidate.hex, phase))
        self.phase, self.current, self.candidate = phase, current, candidate

    def _reserve(self, version):
        self._write('reserved', self.current, version)

    def start(self, meter, *, initial=None):
        """Always start a fresh managed daemon. Resolve incomplete rotation before activation."""
        if self._gateway is not None:
            raise Unavailable('restart')
        def recover():
            self._store = open_store(self.instance, 'system', desktop=True)
            if self.phase == 'reserved':
                # No switch was attempted. A partial pair is safe to delete by its reserved UUID.
                if self._driver.revoke(self.candidate) is not True:
                    raise Unavailable('revoke')
                self._store.revoke(self.candidate)
                self._write('replay' if self.current else 'empty', self.current)
            if self.phase == 'empty':
                if initial is None:
                    raise Unavailable('missing')
                version = self._store.inject(initial, reserve=self._reserve)
                self._write('replay', version)
            elif initial is not None:
                raise Unavailable('invalid')
            return self._store
        gateway = self._gateway = ManagedGateway(meter, _Driver(self), recover,
                                                  activated=lambda v: self._write('active', v))
        gateway.start(lambda: (self.candidate or self.current, self.current if self.candidate else None))
        return gateway

    def rotate(self, stream, restart):
        def provision():
            return self._store.inject(stream, reserve=self._reserve)
        def switch():
            self._write('switch', self.current, self.candidate)
            return restart()
        return self._gateway.rotate(provision, switch)

    def record(self, target, receipt):
        """Mirror actuals only. The provider driver still owns durable dispatch and unknown outcomes."""
        cost = receipt.get('cost') or {}
        values = (*target, receipt['request_id'], receipt.get('tokens'), cost.get('currency'), cost.get('minor'))
        with self._lock, self._db:
            self._db.execute('INSERT INTO pending VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING', values)
            if self._db.execute('SELECT * FROM pending WHERE ws=? AND id=?',
                                (target[0], receipt['request_id'])).fetchone() != values:
                raise Unavailable('reconcile')


class _Driver:
    def __init__(self, launcher):
        self.owner = launcher
        self.driver = launcher._driver
        self.validate = self.driver.validate

    def save(self):
        if self.driver.save() is not True:
            return False
        self.owner._write('saved', self.owner.current)
        return True

    def call(self, provider, target, request_id, payload):
        result = self.driver.call(provider, target, request_id, payload)
        if result['request_id'] != request_id:
            raise Unavailable('reconcile')
        self.owner.record(target, result)
        return result

    def confirm(self, target, request_id):
        self.driver.confirm(target, request_id)
        with self.owner._lock, self.owner._db as db:
            db.execute('DELETE FROM pending WHERE ws=? AND task=? AND id=?', (*target, request_id))

    def revoke(self, previous):
        state = self.owner
        if state.phase == 'remove':
            return True
        state._write('revoke', previous, state.candidate)
        if self.driver.revoke(previous) is not True:
            return False
        state._write('remove', previous, state.candidate)
        return True

    def replay(self, settle):
        state = self.owner
        state._write('replay', state.candidate or state.current)
        with state._lock:
            rows = state._db.execute('SELECT * FROM pending').fetchall()
        for ws, task, rid, tokens, currency, minor in rows:
            receipt = dict(request_id=rid)
            if tokens is not None:
                receipt['tokens'] = tokens
            if currency is not None:
                receipt['cost'] = dict(currency=currency, minor=minor)
            if not settle((ws, task), receipt):
                return False
            self.confirm((ws, task), rid)
        return self.driver.replay(settle) is True
