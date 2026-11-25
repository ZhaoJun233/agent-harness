from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from core.compressor import strip_ansi, summarize_output
from core.pty_runner import PtyRunner, PtyRunSpec


async def test_pty_runner_interactive_write_resize_and_verify(tmp_path: Path) -> None:
    runner = PtyRunner()
    chunks: list[str] = []

    async def _on_out(text: str) -> None:
        chunks.append(text)

    script = (
        "import sys; sys.stdout.write('READY\\n'); sys.stdout.flush(); "
        "line = sys.stdin.readline().strip(); print('GOT:' + line)"
    )
    spec = PtyRunSpec(
        argv=(sys.executable, "-c", script),
        cwd=tmp_path,
        env={},
        task_timeout_sec=10.0,
        verify_cmd=f'"{sys.executable}" -c "print(\'VERIFY_OK\')"',
        verify_timeout_sec=10.0,
    )

    async def _feeder() -> None:
        for _ in range(100):
            if "READY" in "".join(chunks):
                break
            await asyncio.sleep(0.03)
        await runner.resize(100, 30)
        await runner.write("hello-pty\r")

    feed_task = asyncio.create_task(_feeder())
    result = await runner.run(spec, _on_out)
    await feed_task

    assert result.main_exit_code == 0
    assert result.verify_exit_code == 0
    assert result.timed_out is False
    assert result.killed is False
    combined = strip_ansi("".join(chunks))
    assert "GOT:hello-pty" in combined
    assert "VERIFY_OK" in combined


async def test_pty_runner_task_timeout_terminates_tree(tmp_path: Path) -> None:
    runner = PtyRunner()
    chunks: list[str] = []

    async def _on_out(text: str) -> None:
        chunks.append(text)

    spec = PtyRunSpec(
        argv=(sys.executable, "-c", "import time; print('START', flush=True); time.sleep(30)"),
        cwd=tmp_path,
        env={},
        task_timeout_sec=0.35,
    )
    result = await runner.run(spec, _on_out)
    assert result.timed_out is True
    assert "timeout" in "".join(chunks).lower()


async def test_pty_runner_verify_timeout_and_kill_cleanup(tmp_path: Path) -> None:
    runner = PtyRunner()
    chunks: list[str] = []

    async def _on_out(text: str) -> None:
        chunks.append(text)

    verify_code = "import time; print('V_WAIT', flush=True); time.sleep(20)"
    spec = PtyRunSpec(
        argv=(sys.executable, "-c", "print('MAIN_DONE')"),
        cwd=tmp_path,
        env={},
        task_timeout_sec=10.0,
        verify_cmd=f'"{sys.executable}" -c "{verify_code}"',
        verify_timeout_sec=0.35,
    )
    res_timeout = await runner.run(spec, _on_out)
    assert res_timeout.main_exit_code == 0
    assert res_timeout.timed_out is True
    assert res_timeout.verify_exit_code != 0

    kill_spec = PtyRunSpec(
        argv=(sys.executable, "-c", "import time; print('ALIVE', flush=True); time.sleep(30)"),
        cwd=tmp_path,
        env={},
        task_timeout_sec=15.0,
    )

    async def _killer() -> None:
        for _ in range(100):
            if runner.pid is not None:
                break
            await asyncio.sleep(0.03)
        await asyncio.sleep(0.15)
        await runner.kill()

    k_task = asyncio.create_task(_killer())
    res_kill = await runner.run(kill_spec, _on_out)
    await k_task
    assert res_kill.killed is True


def test_compressor_strip_and_summary() -> None:
    raw = "\x1b[32mPASS\x1b[0m\r\nloading 10%\rloading 100%\x07\n"
    cleaned = strip_ansi(raw)
    assert "PASS" in cleaned
    assert "loading 100%" in cleaned
    assert "\x1b" not in cleaned
    long_text = "LINE\n" * 400
    summary = summarize_output(long_text, max_chars=240)
    assert len(summary) <= 240
    assert "truncated" in summary
