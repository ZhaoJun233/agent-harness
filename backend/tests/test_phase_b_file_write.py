from __future__ import annotations

import asyncio
import hashlib
import os
import sys
from collections.abc import AsyncGenerator, Callable, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from types import MappingProxyType
from typing import cast

from httpx import ASGITransport, AsyncClient, Response
from main import create_app

from core.env_manifest import EnvManifest, is_grafted_path_sync, manifest_path, write_manifest_sync
from core.git_ops import git_commit_args, run_git
from core.worktree import WorktreeManager

HDR = MappingProxyType({"X-Harness-Client": "desktop-ui"})


def _seed_repo_sync(repo: Path, outside: Path) -> None:
    (repo / "src").mkdir(parents=True, exist_ok=True)
    for rel, data in (
        ("src/main.py", b"print('v1')\n"),
        ("README.md", b"# Demo\n"),
        (".env", b"SECRET=1\n"),
        (".env.local", b"SECRET=2\n"),
        ("id_rsa", b"PRIVATE\n"),
        ("cert.pem", b"CERT\n"),
        ("blob.bin", b"\x00\x01\x02PNG\xff\xfe"),
        ("big.txt", b"x" * (530 * 1024)),
        ("oversized.txt", b"z" * (1_048_576 + 16)),
        ("readonly.txt", b"locked\n"),
    ):
        (repo / rel).write_bytes(data)
    outside.write_bytes(b"OUTSIDE=1\n")


async def _init_git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    await asyncio.to_thread(_seed_repo_sync, repo, tmp_path / "outside.txt")
    cmds = (("init", "-b", "main"), ("config", "user.name", "T"), ("config", "user.email", "t@l"))
    for args in cmds:
        await run_git(repo, args)
    await run_git(repo, ("add", "src/main.py", "README.md"))
    await run_git(repo, (*(await git_commit_args(repo)), "commit", "-m", "init"))
    return repo


@asynccontextmanager
async def _open_client(repo: Path) -> AsyncGenerator[tuple[AsyncClient, str], None]:
    app = create_app(repo)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws = (await client.get("/api/health")).json()["active_workspace_id"]
        yield client, f"/api/workspaces/{ws}/file"


async def _put(client: AsyncClient, url: str, body: Mapping[str, object]) -> Response:
    return await client.put(url, json=body, headers=HDR)


def _try_symlink_sync(link: Path, target: Path, is_dir: bool = False) -> bool:
    try:
        link.symlink_to(target, target_is_directory=is_dir)
        return True
    except OSError:
        if is_dir and sys.platform == "win32":
            import _winapi

            fn = getattr(_winapi, "CreateJunction", None)
            if callable(fn):
                cast(Callable[[str, str], None], fn)(str(target.resolve()), str(link))
                return True
        return False


async def test_put_workspace_file_happy_path_and_atomic_cleanup(tmp_path: Path) -> None:
    repo = await _init_git_repo(tmp_path)
    async with _open_client(repo) as (client, url):
        no_hdr = await client.put(url, json={"path": "src/main.py", "content": "x\n"})
        assert no_hdr.status_code == 403
        preview = (await client.get(url, params={"path": "src/main.py"}, headers=HDR)).json()
        orig_hash = hashlib.sha256(b"print('v1')\n").hexdigest()
        assert preview["editable"] is True and preview["readonly_reason"] is None
        assert preview["etag"] == orig_hash and isinstance(preview["mtime_ns"], int)
        assert preview["content"] == "print('v1')\n"

        updated = "print('v2')\nprint('done')\n"
        put_res = await _put(
            client, url, {"path": "src/main.py", "content": updated, "expected_etag": orig_hash}
        )
        assert put_res.status_code == 200
        body = put_res.json()
        new_hash = hashlib.sha256(updated.encode("utf-8")).hexdigest()
        assert body["rel_path"] == "src/main.py" and body["worktree_id"] is None
        assert body["etag"] == new_hash and body["size"] == len(updated.encode("utf-8"))
        assert body["line_count"] == 2 and isinstance(body["mtime_ns"], int)
        assert await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == updated.encode()
        assert await asyncio.to_thread(lambda: list((repo / "src").glob(".harness-edit-*"))) == []


async def test_put_workspace_file_optimistic_lock_and_force_overwrite(tmp_path: Path) -> None:
    repo = await _init_git_repo(tmp_path)
    async with _open_client(repo) as (client, url):
        orig = (await client.get(url, params={"path": "src/main.py"}, headers=HDR)).json()["etag"]
        await asyncio.to_thread((repo / "src" / "main.py").write_bytes, b"print('agent')\n")

        stale = await _put(
            client, url, {"path": "src/main.py", "content": "u\n", "expected_etag": orig}
        )
        assert stale.status_code == 409 and stale.json()["code"] == "CONFLICT"
        no_etag = await _put(client, url, {"path": "src/main.py", "content": "u\n"})
        assert no_etag.status_code == 409
        assert await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == b"print('agent')\n"

        f_body = {
            "path": "src/main.py",
            "content": "f\n",
            "expected_etag": orig,
            "force_overwrite": True,
        }
        assert (await _put(client, url, f_body)).status_code == 200
        assert await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == b"f\n"


async def test_put_workspace_file_security_blocks(tmp_path: Path) -> None:
    repo = await _init_git_repo(tmp_path)
    f_sym = await asyncio.to_thread(_try_symlink_sync, repo / "link.py", repo / "src" / "main.py")
    d_sym = await asyncio.to_thread(_try_symlink_sync, repo / "link_dir", repo / "src", True)
    wt = await WorktreeManager(repo).create_worktree("wt-graft")
    await asyncio.to_thread((Path(wt.worktree_path) / "grafted.txt").write_bytes, b"GRAFTED=1\n")
    manifest = EnvManifest(worktree_id="wt-graft", copied_files=("grafted.txt",))
    await asyncio.to_thread(write_manifest_sync, manifest_path(repo, "wt-graft"), manifest)
    async with _open_client(repo) as (client, url):
        blocked = (
            "../outside.txt",
            "/etc/passwd",
            "C:/Windows/System32/hosts",
            ".git/config",
            ".harness/blackboard.db",
            ".env",
            ".env.local",
            "id_rsa",
            "cert.pem",
            "README.md::$DATA",
            ".env::$DATA",
        )
        for bad in blocked:
            r = await _put(client, url, {"path": bad, "content": "x\n", "force_overwrite": True})
            assert r.status_code == 403, f"Expected 403 for {bad}, got {r.status_code}"
        for ads in ("README.md::$DATA", ".env::$DATA"):
            assert (await client.get(url, params={"path": ads}, headers=HDR)).status_code == 403

        for enabled, rel in ((f_sym, "link.py"), (d_sym, "link_dir/main.py")):
            if not enabled:
                continue
            g = (await client.get(url, params={"path": rel}, headers=HDR)).json()
            assert g["editable"] is False and g["readonly_reason"] == "symlink"
            p = await _put(client, url, {"path": rel, "content": "x\n", "force_overwrite": True})
            assert p.status_code == 403

        g_res = await client.get(
            url, params={"path": "grafted.txt", "worktree_id": "wt-graft"}, headers=HDR
        )
        assert g_res.json()["editable"] is False and g_res.json()["readonly_reason"] == "protected"
        gb = {
            "path": "grafted.txt",
            "worktree_id": "wt-graft",
            "content": "x\n",
            "force_overwrite": True,
        }
        assert (await _put(client, url, gb)).status_code == 403


async def test_put_workspace_file_hardening_limits_and_worktree_isolation(tmp_path: Path) -> None:
    repo = await _init_git_repo(tmp_path)
    wt = await WorktreeManager(repo).create_worktree("wt-edit")
    ro_file = repo / "readonly.txt"
    await asyncio.to_thread(os.chmod, ro_file, 0o444)
    try:
        async with _open_client(repo) as (client, url):
            miss = await _put(
                client, url, {"path": "missing.py", "content": "x\n", "force_overwrite": True}
            )
            assert miss.status_code == 404 and not await asyncio.to_thread(
                (repo / "missing.py").exists
            )

            for path, content in (
                ("src", "x\n"),
                (".", "x\n"),
                ("src/main.py", "a\x00b"),
                ("src/main.py", "中" * 400_000),
                ("blob.bin", "text\n"),
                ("oversized.txt", "small\n"),
            ):
                body: dict[str, object] = {
                    "path": path,
                    "content": content,
                    "force_overwrite": True,
                }
                assert (await _put(client, url, body)).status_code == 400

            surr = await client.put(
                url,
                content=b'{"path":"src/main.py","content":"\\ud800","force_overwrite":true}',
                headers={**HDR, "Content-Type": "application/json"},
            )
            assert surr.status_code == 400

            ro = await _put(
                client, url, {"path": "readonly.txt", "content": "x\n", "force_overwrite": True}
            )
            assert ro.status_code == 403 and not await asyncio.to_thread(
                lambda: list(repo.glob(".harness-edit-*"))
            )

            mpath = manifest_path(repo, "wt-edit")
            await asyncio.to_thread(mpath.write_text, "{corrupt", encoding="utf-8")
            assert await asyncio.to_thread(is_grafted_path_sync, repo, "wt-edit", "node_modules/a")
            await asyncio.to_thread(mpath.unlink)
            assert await asyncio.to_thread(is_grafted_path_sync, repo, "wt-edit", "node_modules/a")

            wt_g = await client.get(
                url, params={"path": "src/main.py", "worktree_id": "wt-edit"}, headers=HDR
            )
            wt_body: dict[str, object] = {
                "path": "src/main.py",
                "worktree_id": "wt-edit",
                "content": "print('wt')\n",
                "expected_etag": wt_g.json()["etag"],
            }
            wt_p = await _put(client, url, wt_body)
            assert wt_p.status_code == 200 and wt_p.json()["worktree_id"] == "wt-edit"
            wt_file = Path(wt.worktree_path) / "src" / "main.py"
            assert await asyncio.to_thread(wt_file.read_bytes) == b"print('wt')\n"
            assert (
                await asyncio.to_thread((repo / "src" / "main.py").read_bytes) == b"print('v1')\n"
            )
    finally:
        await asyncio.to_thread(os.chmod, ro_file, 0o644)
