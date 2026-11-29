from __future__ import annotations

import asyncio
import hashlib
import os
import sys
import threading
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from types import MappingProxyType
from typing import cast

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from main import create_app
from pydantic import ValidationError

from core import env_manifest, workspace_file_write
from core.fs_browser import browse_directory, is_sensitive_filename, normalize_rel_path
from core.git_ops import git_commit_args, run_git
from core.workspace_registry import get_session_or_404
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.files import WriteWorkspaceFileRequest

HDR = MappingProxyType({"X-Harness-Client": "desktop-ui"})


def _seed_sync(repo: Path) -> None:
    for rel, data in (
        ("src/main.py", b"print('v1')\n"),
        ("README.md", b"# Demo\n"),
        (".envrc", b"export SECRET=1\n"),
        (".env.d/db.toml", b"pass='secret'\n"),
        ("sub/.env/prod.yaml", b"token: xyz\n"),
    ):
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


async def _init_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    await asyncio.to_thread(_seed_sync, repo)
    cmds = (("init", "-b", "main"), ("config", "user.name", "T"), ("config", "user.email", "t@l"))
    for args in cmds:
        await run_git(repo, args)
    await run_git(repo, ("add", "src/main.py", "README.md"))
    await run_git(repo, (*(await git_commit_args(repo)), "commit", "-m", "init"))
    return repo


@asynccontextmanager
async def _open_app(repo: Path) -> AsyncGenerator[tuple[AsyncClient, str, FastAPI], None]:
    app = create_app(repo)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws = (await client.get("/api/health")).json()["active_workspace_id"]
        yield client, ws, app


def _try_dir_link_sync(link: Path, target: Path) -> bool:
    try:
        link.symlink_to(target, target_is_directory=True)
        return True
    except OSError:
        if sys.platform == "win32":
            import _winapi

            fn = getattr(_winapi, "CreateJunction", None)
            if callable(fn):
                cast(Callable[[str, str], None], fn)(str(target.resolve()), str(link))
                return True
        return False


async def test_h2_1_and_h2_2_unc_nul_trailing_space_and_reserved_devices() -> None:
    bad_dirs = ("\\\\srv\\share", "//srv/share", "\\/srv/share", "/\\srv\\share", "bad\x00", "\x00")
    for bad_dir in bad_dirs:
        with pytest.raises(HarnessError) as exc_info:
            await browse_directory(bad_dir)
        assert exc_info.value.code == ErrorCode.VALIDATION_ERROR

    trailing = ("README.md ", "src/README.md ", "README.md.", "src /main.py", "src./main.py")
    devices = ("CON", "CON.txt", "src/nul.json", "com1", "LPT9.tar.gz", "PRN.md", "aux")
    for bad in (*trailing, *devices):
        with pytest.raises(HarnessError) as exc_info:
            normalize_rel_path(bad)
        assert exc_info.value.status_code == 403, f"Expected 403 for {bad!r}"
    assert normalize_rel_path("src/console.ts") == "src/console.ts"
    assert normalize_rel_path("   ") == ""


def test_h2_5_and_h1_10_darwin_casefold_and_envrc(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert is_sensitive_filename(".envrc") and is_sensitive_filename(".ENVRC.local")
    assert env_manifest.is_private_env_name(".envrc")
    assert env_manifest.is_private_env_path("pkg/.envrc")
    assert not env_manifest.is_private_env_name(".envrc.example")

    mpath = env_manifest.manifest_path(tmp_path, "wt-case")
    env_manifest.write_manifest_sync(
        mpath, env_manifest.EnvManifest(worktree_id="wt-case", copied_files=("grafted.txt",))
    )
    monkeypatch.setattr(env_manifest.os, "name", "posix")
    monkeypatch.setattr(env_manifest.sys, "platform", "darwin")
    assert env_manifest.is_grafted_path_sync(tmp_path, "wt-case", "Grafted.TXT")
    monkeypatch.setattr(env_manifest.sys, "platform", "linux")
    assert not env_manifest.is_grafted_path_sync(tmp_path, "wt-case", "Grafted.TXT")


async def test_h2_6_and_h2_9_sensitive_segments_and_symlink_dir_filtering(tmp_path: Path) -> None:
    repo = await _init_repo(tmp_path)
    (repo / ".harness").mkdir(exist_ok=True)
    pairs = (("sneaky_git", ".git"), ("sneaky_h", ".harness"), ("sneaky_env", ".env.d"))
    links = [
        (name, await asyncio.to_thread(_try_dir_link_sync, repo / name, repo / dst))
        for name, dst in pairs
    ]

    async with _open_app(repo) as (client, ws, _app):
        files_url, file_url = f"/api/workspaces/{ws}/files", f"/api/workspaces/{ws}/file"
        root_entries = (await client.get(files_url, headers=HDR)).json()["entries"]
        root_names = {e["name"] for e in root_entries}
        for name, created in links:
            if created:
                assert name not in root_names

        sub_res = await client.get(files_url, params={"path": ".env.d"}, headers=HDR)
        assert sub_res.json()["entries"][0]["is_sensitive"] is True

        for rel in (".envrc", ".env.d/db.toml", "sub/.env/prod.yaml"):
            g = await client.get(file_url, params={"path": rel}, headers=HDR)
            gb = g.json()
            assert g.status_code == 200 and gb["redacted"] is True and gb["content"] is None
            p = await client.put(
                file_url, json={"path": rel, "content": "x\n", "force_overwrite": True}, headers=HDR
            )
            assert p.status_code == 403


async def test_h2_7_h2_11_concurrent_lock_and_win_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = await _init_repo(tmp_path)
    target = repo / "src" / "main.py"
    orig_etag = hashlib.sha256(b"print('v1')\n").hexdigest()
    lock = threading.Lock()
    req1 = WriteWorkspaceFileRequest(path="src/main.py", content="v2\n", expected_etag=orig_etag)
    req2 = WriteWorkspaceFileRequest(path="src/main.py", content="v3\n", expected_etag=orig_etag)
    results = await asyncio.gather(
        workspace_file_write.write_workspace_file(repo, req1, lock),
        workspace_file_write.write_workspace_file(repo, req2, lock),
        return_exceptions=True,
    )
    ok = [r for r in results if not isinstance(r, BaseException)]
    errs = [r for r in results if isinstance(r, HarnessError)]
    assert len(ok) == 1 and len(errs) == 1 and errs[0].status_code == HTTP_CONFLICT

    monkeypatch.setattr(workspace_file_write, "WIN_REPLACE_DELAYS_SEC", (0.001, 0.001))
    monkeypatch.setattr(workspace_file_write, "WIN_UNLINK_DELAYS_SEC", (0.001,))
    real_replace, real_unlink = os.replace, os.unlink
    monkeypatch.setattr(workspace_file_write.os, "name", "nt")
    calls = {"replace": 0, "unlink": 0}

    def flaky_replace(src: Path, dst: Path) -> None:
        calls["replace"] += 1
        if calls["replace"] < 3:
            raise PermissionError(13, "Sharing violation", None, 32)
        real_replace(src, dst)

    monkeypatch.setattr(workspace_file_write.os, "replace", flaky_replace)
    req3 = WriteWorkspaceFileRequest(path="src/main.py", content="win-ok\n", force_overwrite=True)
    res3 = await workspace_file_write.write_workspace_file(repo, req3, lock)
    assert res3.size == len(b"win-ok\n") and calls["replace"] == 3

    def always_locked(src: Path, dst: Path) -> None:
        raise PermissionError(13, "Sharing violation", None, 32)

    def flaky_unlink(path: Path) -> None:
        calls["unlink"] += 1
        if calls["unlink"] == 1:
            raise PermissionError(13, "Sharing violation", None, 32)
        real_unlink(path)

    monkeypatch.setattr(workspace_file_write.os, "replace", always_locked)
    monkeypatch.setattr(workspace_file_write.os, "unlink", flaky_unlink)
    with pytest.raises(HarnessError) as locked_err:
        await workspace_file_write.write_workspace_file(repo, req3, lock)
    assert locked_err.value.status_code == HTTP_CONFLICT
    assert await asyncio.to_thread(lambda: list(target.parent.glob(".harness-edit-*"))) == []


async def test_h2_10_posix_access_and_chmod_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = await _init_repo(tmp_path)
    req = WriteWorkspaceFileRequest(path="src/main.py", content="p\n", force_overwrite=True)
    allow_flag = [False]

    def _fake_access(_p: object, _m: int) -> bool:
        return allow_flag[0]

    def _fail_chmod(_p: object, _m: int) -> None:
        raise PermissionError("no")

    monkeypatch.setattr(workspace_file_write.os, "name", "posix")
    monkeypatch.setattr(workspace_file_write.os, "access", _fake_access)
    with pytest.raises(HarnessError) as ro_err:
        await workspace_file_write.write_workspace_file(repo, req)
    assert ro_err.value.status_code == 403

    allow_flag[0] = True
    monkeypatch.setattr(workspace_file_write.os, "chmod", _fail_chmod)
    with pytest.raises(HarnessError) as chmod_err:
        await workspace_file_write.write_workspace_file(repo, req)
    assert chmod_err.value.status_code == 403
    assert await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == b"print('v1')\n"


async def test_h2_12_empty_worktree_id_422_and_repo_lock_serialization(tmp_path: Path) -> None:
    repo = await _init_repo(tmp_path)
    async with _open_app(repo) as (client, ws, app):
        file_url = f"/api/workspaces/{ws}/file"
        for blank_wt in ("", "   "):
            with pytest.raises(ValidationError):
                WriteWorkspaceFileRequest(path="src/main.py", worktree_id=blank_wt, content="x\n")
            body = {"path": "src/main.py", "worktree_id": blank_wt, "content": "x\n"}
            r = await client.put(file_url, json=body, headers=HDR)
            assert r.status_code in (400, 422) and r.json()["code"] == "VALIDATION_ERROR"
        assert await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == b"print('v1')\n"

        session = get_session_or_404(app.state.registry, ws)
        payload = {"path": "src/main.py", "content": "locked\n", "force_overwrite": True}
        async with session.worktree.repo_lock:
            put_task = asyncio.create_task(client.put(file_url, json=payload, headers=HDR))
            await asyncio.sleep(0.05)
            assert not put_task.done()
        res = await put_task
        assert res.status_code == 200
        assert await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == b"locked\n"
