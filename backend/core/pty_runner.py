"""PTY 主进程执行、超时守护与独立进程组 Verify-on-Stop 验收运行器。"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from contextlib import suppress

from core.pty_adapter import PtyAdapter, terminate_process_tree
from core.pty_stream import (
    DEFAULT_COLS as DEFAULT_COLS,
)
from core.pty_stream import (
    DEFAULT_ROWS as DEFAULT_ROWS,
)
from core.pty_stream import (
    BoundedTextCapture,
    await_uninterruptible,
    make_utf8_incremental_decoder,
)
from core.pty_stream import (
    PtyRunResult as PtyRunResult,
)
from core.pty_stream import (
    PtyRunSpec as PtyRunSpec,
)

VERIFY_STREAM_READ_BYTES = 4096
WIN_NEW_PROCESS_GROUP = 0x00000200


class PtyRunner:
    def __init__(self) -> None:
        self._adapter = PtyAdapter()
        self._verify_proc: asyncio.subprocess.Process | None = None
        self._killed = False
        self._running = False

    @property
    def pid(self) -> int | None:
        if self._adapter.pid is not None:
            return self._adapter.pid
        return self._verify_proc.pid if self._verify_proc is not None else None

    @property
    def is_running(self) -> bool:
        return self._running

    async def _pump_pty_output(
        self, capture: BoundedTextCapture, on_output: Callable[[str], Awaitable[None]]
    ) -> None:
        while True:
            chunk = await self._adapter.read()
            if not chunk:
                break
            capture.append(chunk)
            await on_output(chunk)

    async def _run_main_pty(
        self,
        spec: PtyRunSpec,
        on_output: Callable[[str], Awaitable[None]],
        on_spawned: Callable[[int | None], Awaitable[None]] | None,
    ) -> tuple[int, bool, str]:
        if self._killed:
            return 1, False, ""
        capture = BoundedTextCapture()
        timed_out = False
        await self._adapter.spawn(spec.argv, spec.cwd, spec.env, spec.dims)
        try:
            if self._killed:
                exit_code = await asyncio.shield(self._adapter.close_and_wait(force_kill=True))
                return exit_code, False, ""
            if on_spawned is not None:
                await on_spawned(self._adapter.pid)
            if self._killed:
                exit_code = await asyncio.shield(self._adapter.close_and_wait(force_kill=True))
                return exit_code, False, ""
            try:
                async with asyncio.timeout(spec.task_timeout_sec):
                    await self._pump_pty_output(capture, on_output)
            except TimeoutError:
                timed_out = True
                banner = (
                    f"\r\n[Harness] Task timeout reached "
                    f"({spec.task_timeout_sec}s), terminating.\r\n"
                )
                capture.append(banner)
                await on_output(banner)
        except BaseException:
            await asyncio.shield(self._adapter.close_and_wait(force_kill=True))
            raise
        exit_code = await await_uninterruptible(
            self._adapter.close_and_wait(force_kill=timed_out or self._killed)
        )
        return exit_code, timed_out, capture.render()

    async def _drain_verify_stream(
        self,
        stream: asyncio.StreamReader | None,
        capture: BoundedTextCapture,
        on_output: Callable[[str], Awaitable[None]],
    ) -> None:
        if stream is None:
            return
        decoder = make_utf8_incremental_decoder()
        while True:
            raw = await stream.read(VERIFY_STREAM_READ_BYTES)
            if not raw:
                break
            text = decoder.decode(raw, final=False)
            if text:
                capture.append(text)
                await on_output(text)
        tail = decoder.decode(b"", final=True)
        if tail:
            capture.append(tail)
            await on_output(tail)

    async def _spawn_verify_proc(self, spec: PtyRunSpec) -> asyncio.subprocess.Process:
        assert spec.verify_cmd is not None
        proc_env = spec.env or None
        if os.name == "nt":
            return await asyncio.create_subprocess_shell(
                spec.verify_cmd,
                cwd=str(spec.cwd),
                env=proc_env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                creationflags=WIN_NEW_PROCESS_GROUP,
            )
        return await asyncio.create_subprocess_shell(
            spec.verify_cmd,
            cwd=str(spec.cwd),
            env=proc_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )

    async def _reap_proc(self, proc: asyncio.subprocess.Process) -> None:
        await asyncio.shield(terminate_process_tree(proc.pid))
        with suppress(OSError):
            await asyncio.shield(proc.wait())

    async def _reap_aborted_spawn(
        self, spawn_task: asyncio.Task[asyncio.subprocess.Process]
    ) -> None:
        try:
            proc = await spawn_task
        except BaseException:
            return
        await self._reap_proc(proc)

    async def _run_verify_cmd(
        self, spec: PtyRunSpec, on_output: Callable[[str], Awaitable[None]]
    ) -> tuple[int, bool, str]:
        if self._killed:
            return 1, False, ""
        capture, timed_out = BoundedTextCapture(), False
        header = f"\r\n[Harness] Running verify_cmd: {spec.verify_cmd}\r\n"
        capture.append(header)
        await on_output(header)
        if self._killed:
            return 1, False, capture.render()
        spawn_task = asyncio.create_task(self._spawn_verify_proc(spec))
        try:
            proc = await asyncio.shield(spawn_task)
        except asyncio.CancelledError:
            await await_uninterruptible(self._reap_aborted_spawn(spawn_task))
            raise
        self._verify_proc = proc
        try:
            if self._killed:
                await self._reap_proc(proc)
                return 1, False, capture.render()
            async with asyncio.timeout(spec.verify_timeout_sec):
                await self._drain_verify_stream(proc.stdout, capture, on_output)
                code = await proc.wait()
        except TimeoutError:
            timed_out = True
            await self._reap_proc(proc)
            banner = f"\r\n[Harness] verify_cmd timeout ({spec.verify_timeout_sec}s), killed.\r\n"
            capture.append(banner)
            await on_output(banner)
            code = 124
        except BaseException:
            await self._reap_proc(proc)
            raise
        finally:
            self._verify_proc = None
        return code, timed_out, capture.render()

    async def run(
        self,
        spec: PtyRunSpec,
        on_output: Callable[[str], Awaitable[None]],
        on_verifying: Callable[[], Awaitable[bool | None]] | None = None,
        on_spawned: Callable[[int | None], Awaitable[None]] | None = None,
    ) -> PtyRunResult:
        if self._killed:
            return PtyRunResult(main_exit_code=1, killed=True)
        self._running = True
        try:
            main_code, main_to, main_out = await self._run_main_pty(spec, on_output, on_spawned)
            has_verify = bool(spec.verify_cmd and spec.verify_cmd.strip())
            if main_to or self._killed or main_code != 0 or not has_verify:
                return PtyRunResult(
                    main_exit_code=main_code,
                    verify_exit_code=None,
                    timed_out=main_to,
                    killed=self._killed,
                    main_output=main_out,
                    verify_output="",
                )
            if on_verifying is not None and await on_verifying() is False:
                return PtyRunResult(
                    main_exit_code=main_code,
                    verify_exit_code=126,
                    verify_denied=True,
                    timed_out=False,
                    killed=self._killed,
                    main_output=main_out,
                    verify_output="[Policy DENIED] verify_cmd rejected.\r\n",
                )
            v_code, v_to, v_out = await self._run_verify_cmd(spec, on_output)
            return PtyRunResult(
                main_exit_code=main_code,
                verify_exit_code=v_code,
                timed_out=v_to,
                killed=self._killed,
                main_output=main_out,
                verify_output=v_out,
            )
        finally:
            self._running = False

    async def write(self, data: str) -> None:
        await self._adapter.write(data)

    async def resize(self, cols: int, rows: int) -> None:
        await self._adapter.resize(cols, rows)

    async def kill(self) -> None:
        self._killed = True
        await terminate_process_tree(self._adapter.pid)
        verify_proc = self._verify_proc
        if verify_proc is not None and verify_proc.returncode is None:
            await terminate_process_tree(verify_proc.pid)
