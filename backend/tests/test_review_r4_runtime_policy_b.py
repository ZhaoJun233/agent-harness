"""Review R4 回归测试 B：Policy drain_gate、停机取消安全、PTY/看门狗与指针/提交防线。"""

from __future__ import annotations

import asyncio
import functools
import os
from pathlib import Path
from types import SimpleNamespace

import httpx
import main as backend_main
import pytest
from tests.worktree_fixtures import init_repo

import core.pty_adapter as pty_adapter_mod
import core.teardown_pointers as teardown_mod
from core.git_ops import create_snapshot_commit, run_git
from core.pty_runner import PtyRunner, PtyRunSpec
from core.runtime_guard import RequestDrainGate, drain_and_close_components
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from core.worktree_commits import is_protected_commit_path


class _FakePsProc:
    def __init__(self, payload: bytes) -> None:
        self.returncode, self._payload = 0, payload

    async def communicate(self) -> tuple[bytes, bytes]:
        return self._payload, b""


def _ret_true(*_a: object) -> bool:
    return True


def _ret_false(*_a: object) -> bool:
    return False


def _seed_snapshot_files_sync(repo: Path, protected: tuple[str, ...]) -> None:
    for rel in protected:
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("secret\n", encoding="utf-8")
    (repo / "packages/web/src").mkdir(parents=True, exist_ok=True)
    (repo / "packages/web/src/index.ts").write_text("export const ok = 1;\n", encoding="utf-8")
    (repo / ".env.example").write_text("KEY=\n", encoding="utf-8")


async def test_h1_4_policy_check_tracks_wait_in_drain_gate_and_ignores_idle_task_id(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    app = backend_main.create_app(initial_workspace=repo)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        reg: WorkspaceRegistry = app.state.registry
        ws_id = reg.active_workspace_id
        assert ws_id is not None
        session = get_session_or_404(reg, ws_id)
        payload = {
            "agent_id": "agent-1",
            "task_id": "forged-task-id",
            "command": "git push origin main",
            "cwd": str(repo),
        }
        check_task = asyncio.create_task(
            client.post("/api/policy/check", headers={"X-Harness-Client": "cli-hook"}, json=payload)
        )
        for _ in range(40):
            if session.policy.list_pending():
                break
            await asyncio.sleep(0.02)
        pending = session.policy.list_pending()
        assert len(pending) == 1 and pending[0].task_id is None
        assert session.drain_gate.active_count == 1
        res = await client.post(
            f"/api/workspaces/{ws_id}/approvals/{pending[0].request_id}",
            headers={"X-Harness-Client": "desktop-ui"},
            json={"approved": True, "allow_task_similar": True},
        )
        assert res.status_code == 200 and res.json()["allow_task_similar"] is False
        resp = await check_task
        assert resp.status_code == 200 and resp.json()["allowed"] is True
        assert session.drain_gate.active_count == 0


async def test_h1_6_drain_and_close_components_completes_all_steps_on_cancel() -> None:
    gate = RequestDrainGate()
    drain_started, drain_release = asyncio.Event(), asyncio.Event()
    calls: list[str] = []

    class _FakeDeps:
        async def stop_orchestrator(self, close: bool = False) -> object:
            await asyncio.sleep(0.02)
            calls.append(f"stop:{close}")
            return None

        async def clear_scope(
            self, task_id: str | None = None, agent_id: str | None = None, close: bool = False
        ) -> None:
            calls.append("clear_policy")

        async def aclose(self) -> None:
            calls.append("aclose")

    async def _hold_gate() -> None:
        async with gate.track():
            drain_started.set()
            await drain_release.wait()

    deps = _FakeDeps()
    holder = asyncio.create_task(_hold_gate())
    await drain_started.wait()
    task = asyncio.create_task(
        drain_and_close_components(gate, deps, deps, lambda: calls.append("clear_hub"), deps)
    )
    await asyncio.sleep(0.02)
    task.cancel()
    await asyncio.sleep(0.01)
    drain_release.set()
    await holder
    with pytest.raises(asyncio.CancelledError):
        await task
    assert calls == ["stop:True", "clear_policy", "clear_hub", "aclose"]


async def test_h1_9_verify_spawn_cancel_reaps_late_child(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    started, release = asyncio.Event(), asyncio.Event()
    killed_pids, waited = list[int](), list[int]()

    async def _wait() -> int:
        waited.append(54321)
        return 0

    async def _fast_main(*_args: object) -> tuple[int, bool, str]:
        return 0, False, ""

    async def _slow_spawn(*_args: object) -> object:
        started.set()
        await release.wait()
        return SimpleNamespace(pid=54321, returncode=None, stdout=None, wait=_wait)

    async def _fake_term(pid: int | None) -> None:
        if pid is not None:
            killed_pids.append(pid)

    monkeypatch.setattr(PtyRunner, "_run_main_pty", _fast_main)
    monkeypatch.setattr(PtyRunner, "_spawn_verify_proc", _slow_spawn)
    monkeypatch.setattr("core.pty_runner.terminate_process_tree", _fake_term)
    spec = PtyRunSpec(argv=("echo", "ok"), cwd=tmp_path, env={}, verify_cmd="echo ok")
    run_task = asyncio.create_task(PtyRunner().run(spec, lambda _c: asyncio.sleep(0)))
    await asyncio.wait_for(started.wait(), timeout=2.0)
    run_task.cancel()
    await asyncio.sleep(0.01)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await run_task
    assert killed_pids == [54321] and waited == [54321]


async def test_h1_9_suicide_guard_and_ps_zombie_detection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    called_exec: list[tuple[object, ...]] = []
    killpg_calls: list[tuple[int, int]] = []

    async def _fake_exec(*args: object, **_kwargs: object) -> object:
        called_exec.append(args)
        return None

    def _const_int(_pid: int = 0) -> int:
        return 9999

    def _killpg(pg: int, sig: int) -> None:
        killpg_calls.append((pg, sig))

    monkeypatch.setattr(asyncio, "create_subprocess_exec", _fake_exec)
    await pty_adapter_mod.terminate_process_tree(os.getpid())
    assert called_exec == []

    fake_posix = SimpleNamespace(
        name="posix", getpid=lambda: 1000, getpgid=_const_int, getpgrp=_const_int, killpg=_killpg
    )
    monkeypatch.setattr(pty_adapter_mod, "os", fake_posix)
    monkeypatch.setattr(pty_adapter_mod, "SIGTERM_GRACE_SEC", 0.0)
    await pty_adapter_mod.terminate_process_tree(12345)
    assert killpg_calls == []

    monkeypatch.setattr(backend_main, "is_parent_alive_sync", _ret_true)
    monkeypatch.setattr(backend_main.sys, "platform", "darwin")
    monkeypatch.setattr(Path, "is_file", _ret_false)

    async def _fake_ps(payload: bytes, *_a: object, **_kw: object) -> _FakePsProc:
        return _FakePsProc(payload)

    sub_mod = backend_main.asyncio
    monkeypatch.setattr(sub_mod, "create_subprocess_exec", functools.partial(_fake_ps, b"Z+\n"))
    assert await backend_main.is_parent_alive(4242) is False
    monkeypatch.setattr(sub_mod, "create_subprocess_exec", functools.partial(_fake_ps, b"S+\n"))
    assert await backend_main.is_parent_alive(4242) is True


async def test_h1_10_dangling_dir_symlink_and_nested_protected_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[str] = []

    def _fail_unlink(_p: object) -> None:
        raise PermissionError("win dir symlink")

    def _mark(tag: str, *_a: object) -> None:
        events.append(tag)

    fake_os = SimpleNamespace(
        name="nt",
        path=SimpleNamespace(islink=_ret_true, isdir=_ret_false, isjunction=_ret_false),
        unlink=_fail_unlink,
        rmdir=functools.partial(_mark, "rmdir"),
        chmod=functools.partial(_mark, "chmod"),
    )
    monkeypatch.setattr(teardown_mod, "os", fake_os)
    assert teardown_mod.unlink_pointer_sync(tmp_path / "dangling-dir-link") is True
    assert events == ["rmdir"]

    repo = tmp_path / "snap-repo"
    await init_repo(repo)
    protected = (
        "packages/web/node_modules/pkg/index.js",
        "apps/api/.harness/blackboard.db",
        ".envrc",
        "services/auth/.envrc",
        "packages/web/.env.local",
    )
    assert all(is_protected_commit_path(rel, frozenset()) for rel in protected)
    await asyncio.to_thread(_seed_snapshot_files_sync, repo, protected)
    await create_snapshot_commit(repo, "snapshot test")
    _, raw, _ = await run_git(repo, ("ls-tree", "-r", "--name-only", "HEAD"))
    committed = set(raw.splitlines())
    assert "packages/web/src/index.ts" in committed and ".env.example" in committed
    assert all(rel not in committed for rel in protected)
