"""Shared Windows kill-on-close job for suspended process launch."""

from __future__ import annotations

import ctypes
import functools
import struct
import sys
from contextlib import suppress
from ctypes import wintypes

JOB_OBJECT_EXTENDED_LIMIT_INFO = 9
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
PROCESS_SET_QUOTA = 0x0100
PROCESS_TERMINATE = 0x0001
PROCESS_SUSPEND_RESUME = 0x0800
LIMIT_FLAGS_OFFSET = 16
PTR_64_BYTES = 8
EXTENDED_LIMIT_INFO_SIZE = 144 if ctypes.sizeof(ctypes.c_void_p) == PTR_64_BYTES else 112


@functools.cache
def _kernel32() -> ctypes.CDLL | None:
    if sys.platform != "win32":
        return None
    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    dll.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    dll.CreateJobObjectW.restype = wintypes.HANDLE
    dll.SetInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    dll.SetInformationJobObject.restype = wintypes.BOOL
    dll.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    dll.OpenProcess.restype = wintypes.HANDLE
    dll.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    dll.AssignProcessToJobObject.restype = wintypes.BOOL
    dll.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    dll.TerminateJobObject.restype = wintypes.BOOL
    dll.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    dll.TerminateProcess.restype = wintypes.BOOL
    dll.CloseHandle.argtypes = [wintypes.HANDLE]
    dll.CloseHandle.restype = wintypes.BOOL
    return dll


@functools.cache
def _ntdll() -> ctypes.CDLL | None:
    if sys.platform != "win32":
        return None
    dll = ctypes.WinDLL("ntdll", use_last_error=True)
    dll.NtResumeProcess.argtypes = [wintypes.HANDLE]
    dll.NtResumeProcess.restype = wintypes.LONG
    return dll


class WinJobObject:
    def __init__(self, handle: int) -> None:
        self._handle: int | None = handle

    def assign(self, pid: int) -> bool:
        k32 = _kernel32()
        if self._handle is None or k32 is None:
            return False
        proc = k32.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, False, pid)
        if not proc:
            return False
        try:
            return bool(k32.AssignProcessToJobObject(self._handle, proc))
        finally:
            k32.CloseHandle(proc)

    def assign_and_resume(self, pid: int) -> None:
        k32, nt = _kernel32(), _ntdll()
        if self._handle is None or k32 is None or nt is None:
            raise RuntimeError("Windows Job API unavailable")
        rights = PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SUSPEND_RESUME
        proc = k32.OpenProcess(rights, False, pid)
        if not proc:
            self.terminate_and_close()
            raise RuntimeError(f"OpenProcess failed for PID {pid}")
        try:
            if not k32.AssignProcessToJobObject(self._handle, proc):
                k32.TerminateProcess(proc, 1)
                self.terminate_and_close()
                raise RuntimeError(f"AssignProcessToJobObject failed for PID {pid}")
            if int(nt.NtResumeProcess(proc)) != 0:
                k32.TerminateProcess(proc, 1)
                self.terminate_and_close()
                raise RuntimeError(f"NtResumeProcess failed for PID {pid}")
        finally:
            k32.CloseHandle(proc)

    def terminate_and_close(self) -> None:
        handle = self._handle
        self._handle = None
        k32 = _kernel32()
        if handle is None or k32 is None:
            return
        with suppress(OSError):
            k32.TerminateJobObject(handle, 1)
        with suppress(OSError):
            k32.CloseHandle(handle)


def create_win_job() -> WinJobObject:
    k32 = _kernel32()
    if k32 is None:
        raise RuntimeError("Windows Job API unavailable")
    handle = k32.CreateJobObjectW(None, None)
    if not handle:
        raise RuntimeError("CreateJobObjectW failed")
    buf = ctypes.create_string_buffer(EXTENDED_LIMIT_INFO_SIZE)
    struct.pack_into("<I", buf, LIMIT_FLAGS_OFFSET, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
    ok = k32.SetInformationJobObject(
        handle, JOB_OBJECT_EXTENDED_LIMIT_INFO, buf, EXTENDED_LIMIT_INFO_SIZE
    )
    job = WinJobObject(int(handle))
    if not ok:
        job.terminate_and_close()
        raise RuntimeError("SetInformationJobObject failed")
    return job


def attach_win_job(pid: int) -> WinJobObject | None:
    try:
        job = create_win_job()
    except RuntimeError:
        return None
    if not job.assign(pid):
        job.terminate_and_close()
        return None
    return job
