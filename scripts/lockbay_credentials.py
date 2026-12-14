"""Long-lived credentials for the trusted gateway only. No ambient configuration."""

import ctypes as c
import hmac
import os
import re
import stat
import sys
from ctypes import wintypes as w
from dataclasses import dataclass
from typing import Protocol
from uuid import UUID, uuid4


class Unavailable(Exception):
    """Only fixed error classifications may cross the gateway boundary."""


@dataclass(frozen=True, repr=False)
class Keys:
    provider: bytes
    bootstrap: bytes

    def __post_init__(self):
        for raw in (self.provider, self.bootstrap):
            if not isinstance(raw, bytes) or not re.fullmatch(rb'[!-~]{16,2560}', raw):
                raise Unavailable('invalid')
        if hmac.compare_digest(self.provider, self.bootstrap):
            raise Unavailable('invalid')


class Store(Protocol):
    def inject(self, stream, *, reserve=None) -> UUID: ...
    def read(self, version: UUID) -> Keys: ...
    def revoke(self, version: UUID) -> None: ...


def private_pipe(stream) -> Keys:
    """The launcher supplies a dedicated, inherited anonymous pipe and closes it."""
    try:
        if stat.S_ISFIFO(os.fstat(stream.fileno()).st_mode):
            data = stream.read(5123)
            if data.count(b'\n') == 2 and data.endswith(b'\n'):
                provider, bootstrap, _ = data.split(b'\n')
                return Keys(provider, bootstrap)
    except (OSError, ValueError, AttributeError):
        pass
    raise Unavailable('pipe')


class Injected:
    """Volatile headless store. Only accept provisioning from an inherited pipe."""

    def __init__(self):
        self._slots = {}

    def inject(self, stream, *, reserve=None) -> UUID:
        version = uuid4()
        keys = private_pipe(stream)
        if reserve is not None:
            reserve(version)
        self._slots[version] = keys
        return version

    def read(self, version: UUID) -> Keys:
        if version not in self._slots:
            raise Unavailable('missing')
        return self._slots[version]

    def revoke(self, version: UUID) -> None:
        self._slots.pop(version, None)


class _Credential(c.Structure):
    _fields_ = [('Flags', w.DWORD), ('Type', w.DWORD), ('TargetName', w.LPWSTR), ('Comment', w.LPWSTR),
                ('LastWritten', w.FILETIME), ('Size', w.DWORD), ('Blob', c.c_void_p), ('Persist', w.DWORD),
                ('Count', w.DWORD), ('Attributes', c.c_void_p), ('Alias', w.LPWSTR), ('UserName', w.LPWSTR)]


def _api():
    api = c.WinDLL('advapi32.dll', use_last_error=True, winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    ptr = c.POINTER(_Credential)
    api.CredReadW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, c.POINTER(ptr)]
    api.CredWriteW.argtypes = [ptr, w.DWORD]
    api.CredDeleteW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD]
    api.CredFree.argtypes = [c.c_void_p]
    api.CredFree.restype = None
    return api


class _Windows:
    # Current user's logon vault, local-machine persistence, never enumerate.
    def __init__(self, instance):
        if not isinstance(instance, UUID):
            raise Unavailable('instance')
        self._prefix = f'Lockbay/{instance.hex}/'
        self._api = _api()

    def _names(self, version):
        if not isinstance(version, UUID):
            raise Unavailable('version')
        return [f'{self._prefix}{purpose}/{version.hex}' for purpose in ('provider', 'gateway-bootstrap')]

    def _read(self, name):
        ptr = c.POINTER(_Credential)()
        if not self._api.CredReadW(name, 1, 0, c.byref(ptr)):
            raise Unavailable('missing' if c.get_last_error() == 1168 else 'store')
        try:
            item = ptr.contents
            if not item.Blob or not 16 <= item.Size <= 2560:
                raise Unavailable('invalid')
            return c.string_at(item.Blob, item.Size)
        finally:
            self._api.CredFree(ptr)

    def read(self, version):
        return Keys(*(self._read(name) for name in self._names(version)))

    def _delete(self, names):
        failed = False
        for name in names:
            if not self._api.CredDeleteW(name, 1, 0) and c.get_last_error() != 1168:
                failed = True
        if failed:
            raise Unavailable('delete')

    def revoke(self, version):
        self._delete(self._names(version))

    def inject(self, stream, *, reserve=None):
        keys = private_pipe(stream)
        # No caller-selected write targets. Roll back only successfully created entries.
        version = uuid4()
        if reserve is not None:
            reserve(version)
        written = []
        try:
            for name, raw in zip(self._names(version), (keys.provider, keys.bootstrap), strict=True):
                buf = c.create_string_buffer(raw)
                item = _Credential(Type=1, TargetName=name, Size=len(raw), Blob=c.addressof(buf), Persist=2)
                try:
                    if not self._api.CredWriteW(c.byref(item), 0):
                        raise Unavailable('write')
                    written.append(name)
                finally:
                    c.memset(buf, 0, len(buf))
                if not hmac.compare_digest(raw, self._read(name)):
                    raise Unavailable('verification')
            return version
        except BaseException:
            self._delete(written)
            raise


def open_store(instance: UUID, mode='disabled', *, desktop=False) -> Store:
    if not isinstance(instance, UUID):
        raise Unavailable('instance')
    if mode == 'pipe':
        return Injected()
    if mode == 'system':
        if sys.platform != 'win32':
            # Future Secret Service and Keychain backends implement Store here.
            raise Unavailable('unsupported')
        if desktop is not True:
            raise Unavailable('disabled')
        try:
            return _Windows(instance)
        except (OSError, AttributeError):
            pass
        raise Unavailable('store')
    raise Unavailable('disabled')
