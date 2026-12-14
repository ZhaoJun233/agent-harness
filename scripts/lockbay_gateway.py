"""Trusted gateway admission and rotation. Import from a trusted launcher, never a PTY."""

import hashlib
import hmac
import http.client
import json
import re
import sys
import threading
import time
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from uuid import UUID

if __package__:
    from .lockbay_credentials import Store, Unavailable
else:
    from lockbay_credentials import Store, Unavailable


@dataclass(frozen=True)
class Meter:
    port: int
    key: str = field(repr=False)

    def __post_init__(self):
        if type(self.port) is not int or not 0 < self.port < 65536 or not re.fullmatch('[0-9a-f]{64}', self.key):
            raise Unavailable('meter')

    def _post(self, path, body):
        channel = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            channel.request('POST', path, json.dumps(body), {
                'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self.key,
                'X-Lockbay-Client': 'usage-gateway'})
            response = channel.getresponse()
            if response.status == 200:
                return json.loads(response.read(65536))
            if response.status == 409:
                return None
        except (OSError, http.client.HTTPException, ValueError):
            pass
        finally:
            channel.close()
        raise Unavailable('transport')

    def control(self, action, **data):
        result = self._post('/api/usage/gateway', dict(action=action, **data))
        if result is None:
            raise Unavailable('handshake')
        return result

    def event(self, target, body):
        workspace, task = target
        if not all(re.fullmatch('[a-zA-Z0-9_-]{1,64}', item) for item in target):
            raise Unavailable('target')
        return self._post(f'/api/workspaces/{workspace}/tasks/{task}/usage/events', body)


class ManagedGateway:
    """One instance per daemon. The trusted driver owns provider I/O and durable receipts."""

    def __init__(self, meter: Meter, driver, store: Store | Callable[[], Store] | None = None, *, activated=None):
        self._meter = meter
        self._driver = driver
        self._activated = activated
        self._store = store
        self._condition = threading.Condition()
        self._running = 0
        self._active = None
        self._started = False
        self._failed = False
        self._fingerprints = None
        self._leases = {}

    def _pause(self):
        self._active = None
        self._leases.clear()
        if self._meter.control('pause').get('paused') is not True:
            raise Unavailable('pause')

    @contextmanager
    def _guard(self):
        # Drop exception messages and chains, including any from third-party callbacks.
        with self._condition:
            try:
                yield
                return
            except Exception as error:
                self._failed = True
                reason = 'operation'
                if type(error) is Unavailable and len(error.args) == 1 and type(error.args[0]) is str and error.args[0] in {
                    'disabled', 'unsupported', 'invalid', 'missing', 'store', 'pipe', 'verification',
                    'handshake', 'transport', 'save', 'revoke', 'reconcile', 'delete', 'pause', 'restart',
                }:
                    reason = error.args[0]
            try:
                self._pause()
            except Exception:
                reason = 'pause'
            print('lockbay: gateway paused', reason, file=sys.stderr)
            raise Unavailable(reason) from None

    def _validated(self, version, *, rotating=False):
        if self._store is None:
            raise Unavailable('disabled')
        if not isinstance(version, UUID):
            raise Unavailable('invalid')
        keys = self._store.read(version)
        current = tuple(hashlib.sha256(value).digest() for value in (keys.provider, keys.bootstrap))
        if hashlib.sha256(self._meter.key.encode()).digest() in current:
            raise Unavailable('verification')
        if self._fingerprints is not None:
            if rotating and set(current).intersection(self._fingerprints):
                raise Unavailable('verification')
            if not rotating and current != self._fingerprints:
                raise Unavailable('verification')
        if self._driver.validate(keys) is not True:
            raise Unavailable('verification')
        self._fingerprints = current
        return keys

    def _activate(self, version, previous=None):
        if previous is not None and (not isinstance(previous, UUID) or previous == version):
            raise Unavailable('verification')
        nonce = self._meter.control('handshake')['challenge']
        if str(UUID(nonce)) != nonce:
            raise Unavailable('handshake')
        if previous is not None:
            if self._driver.revoke(previous) is not True:
                raise Unavailable('revoke')
            self._store.revoke(previous)
        if self._driver.replay(self.settle) is not True:
            raise Unavailable('reconcile')
        self._validated(version)
        if self._meter.control('activate', challenge=nonce).get('paused') is not False:
            raise Unavailable('handshake')
        if self._activated is not None:
            self._activated(version)
        self._active = version

    def start(self, version: UUID | Callable[[], tuple[UUID, UUID | None]]):
        with self._guard():
            if self._started:
                raise Unavailable('restart')
            self._started = True
            if callable(self._store):
                self._store = self._store()
            version, previous = version() if callable(version) else (version, None)
            self._validated(version)
            self._activate(version, previous)

    def rotate(self, provision, restart):
        with self._guard():
            previous = self._active
            self._pause()
            if previous is None:
                raise Unavailable('restart')
            if not self._condition.wait_for(lambda: self._running == 0, timeout=30):
                raise Unavailable('save')
            if self._failed or self._driver.save() is not True:
                raise Unavailable('save')
            version = provision()
            if version == previous:
                raise Unavailable('verification')
            self._validated(version, rotating=True)
            original = self._meter
            replacement = restart()
            if not isinstance(replacement, Meter) or hmac.compare_digest(replacement.key, original.key):
                raise Unavailable('restart')
            self._meter = replacement
            self._validated(version)
            self._activate(version, previous)
            return version

    def heartbeat(self, target, **capabilities):
        with self._guard():
            if self._active is None:
                return False
            self._validated(self._active)
            self._leases.pop(target, None)
            deadline = time.monotonic() + 5
            result = self._meter.event(target, dict(event='heartbeat', **capabilities))
            if result and result.get('online') and time.monotonic() < deadline:
                self._leases[target] = (capabilities['attempt'], deadline)
                return True
            return False

    def settle(self, target, receipt):
        # Settlement remains available when credentials are unavailable or revoked.
        result = self._meter.event(target, dict(event='settle', **receipt))
        return bool(result and not (result['limits'].get('tokens') and result['missing_tokens'])
                    and not (result['limits'].get('cost') and result['missing_cost']))

    def forward(self, target, attempt, request_id, payload):
        with self._guard():
            if self._active is None:
                return False
            owner, deadline = self._leases.get(target, (None, 0))
            if owner != attempt or time.monotonic() >= deadline:
                return False
            keys = self._validated(self._active)
            if time.monotonic() >= deadline:
                return False
            event = dict(event='begin', attempt=attempt, request_id=request_id)
            result = self._meter.event(target, event)
            if not result:
                return False
            if not result.get('online') or time.monotonic() >= deadline:
                raise Unavailable('reconcile')
            self._running += 1
        try:
            # Provider I/O stays outside the admission lock so renewals can proceed.
            try:
                receipt = self._driver.call(keys.provider, target, request_id, payload)
                if receipt['request_id'] == request_id and self.settle(target, receipt):
                    self._driver.confirm(target, request_id)
                    return True
            except Exception:
                pass
            with self._guard():
                raise Unavailable('reconcile')
        finally:
            with self._condition:
                self._running -= 1
                self._condition.notify_all()
