from __future__ import annotations

import asyncio
from pathlib import Path
from types import MappingProxyType

from httpx import ASGITransport, AsyncClient
from main import create_app

from core.git_ops import git_commit_args, run_git
from core.worktree import WorktreeManager

DESKTOP_HEADERS = MappingProxyType({"X-Harness-Client": "desktop-ui"})


def _seed_files_sync(repo: Path, outside_secret: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "src").mkdir(exist_ok=True)
    (repo / "src" / "main.py").write_text("print('ok')\n", encoding="utf-8")
    (repo / "README.md").write_text("# Demo\n\nhello\n", encoding="utf-8")
    (repo / ".env").write_text("API_KEY=super-secret\n", encoding="utf-8")
    (repo / ".env.local").write_text("TOKEN=secret-local\n", encoding="utf-8")
    (repo / "server.key").write_text("PRIVATE KEY\n", encoding="utf-8")
    (repo / "id_ecdsa.pub").write_text("ECDSA\n", encoding="utf-8")
    (repo / "id_dsa.bak").write_text("DSA\n", encoding="utf-8")
    (repo / "node_modules").mkdir(exist_ok=True)
    (repo / "node_modules" / "pkg.js").write_text("module.exports = 1;\n", encoding="utf-8")
    (repo / "blob.bin").write_bytes(b"\x00\x01\x02PNG\xff\xfe")
    (repo / "huge_bytes.txt").write_bytes(b"a" * (530 * 1024))
    (repo / "huge_lines.txt").write_text(
        "\n".join(f"line-{i}" for i in range(5100)), encoding="utf-8"
    )
    outside_secret.write_text("OUTSIDE_SECRET=1\n", encoding="utf-8")


async def _init_repo(repo: Path, outside_secret: Path) -> None:
    await asyncio.to_thread(_seed_files_sync, repo, outside_secret)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "src/main.py", "README.md"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "seed"))


def _try_symlink_sync(link_path: Path, target_path: Path) -> bool:
    try:
        link_path.symlink_to(target_path)
        return True
    except OSError:
        return False


async def test_workspace_files_listing_preview_redaction_and_truncation(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    outside = tmp_path / "outside.txt"
    await _init_repo(repo, outside)
    symlink_made = await asyncio.to_thread(_try_symlink_sync, repo / "escape.txt", outside)
    inner_sym = await asyncio.to_thread(_try_symlink_sync, repo / "safe.txt", repo / ".env")
    app = create_app(repo)

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws = (await client.get("/api/health")).json()["active_workspace_id"]
        files_url, file_url = f"/api/workspaces/{ws}/files", f"/api/workspaces/{ws}/file"
        assert (await client.get(files_url)).status_code == 403

        root_res = await client.get(files_url, headers=DESKTOP_HEADERS)
        assert root_res.status_code == 200
        entries = {item["name"]: item for item in root_res.json()["entries"]}
        assert entries["src"]["is_dir"] is True
        assert entries[".env.local"]["is_sensitive"] is True
        assert entries["id_ecdsa.pub"]["is_sensitive"] is True
        assert entries["id_dsa.bak"]["is_sensitive"] is True
        assert entries["node_modules"]["is_ignored"] is True
        if symlink_made:
            assert "escape.txt" not in entries
        if inner_sym:
            assert entries["safe.txt"]["is_sensitive"] is True

        md_res = await client.get(file_url, params={"path": "README.md"}, headers=DESKTOP_HEADERS)
        assert md_res.status_code == 200
        md_body = md_res.json()
        assert md_body["language_hint"] == "markdown" and "# Demo" in md_body["content"]
        assert md_body["editable"] is True and md_body["readonly_reason"] is None
        assert isinstance(md_body["etag"], str) and isinstance(md_body["mtime_ns"], int)

        for sensitive_path in (".env", ".env.local", "server.key", "id_ecdsa.pub", "id_dsa.bak"):
            sec_res = await client.get(
                file_url, params={"path": sensitive_path}, headers=DESKTOP_HEADERS
            )
            body = sec_res.json()
            assert (
                sec_res.status_code == 200
                and body["redacted"] is True
                and body["content"] is None
                and body["editable"] is False
                and body["readonly_reason"] == "sensitive"
                and body["etag"] is None
            )

        if inner_sym:
            sym_env = await client.get(
                file_url, params={"path": "safe.txt"}, headers=DESKTOP_HEADERS
            )
            assert sym_env.status_code == 200 and sym_env.json()["redacted"] is True
            assert sym_env.json()["content"] is None

        bin_res = await client.get(file_url, params={"path": "blob.bin"}, headers=DESKTOP_HEADERS)
        assert bin_res.status_code == 200 and bin_res.json()["is_binary"] is True
        assert bin_res.json()["content"] is None and bin_res.json()["readonly_reason"] == "binary"

        bytes_res = await client.get(
            file_url, params={"path": "huge_bytes.txt"}, headers=DESKTOP_HEADERS
        )
        assert bytes_res.status_code == 200 and bytes_res.json()["truncated"] is True
        assert bytes_res.json()["editable"] is False and bytes_res.json()["etag"] is None

        lines_res = await client.get(
            file_url, params={"path": "huge_lines.txt"}, headers=DESKTOP_HEADERS
        )
        assert lines_res.status_code == 200 and lines_res.json()["truncated"] is True
        assert lines_res.json()["line_count"] == 5000
        assert lines_res.json()["readonly_reason"] == "truncated"

        for bad_path in ("../outside.txt", "C:/Windows/System32", "/etc/passwd"):
            err_res = await client.get(file_url, params={"path": bad_path}, headers=DESKTOP_HEADERS)
            assert err_res.status_code in (400, 403)

        if symlink_made:
            sym_res = await client.get(
                file_url, params={"path": "escape.txt"}, headers=DESKTOP_HEADERS
            )
            assert sym_res.status_code == 403


async def test_workspace_files_blocks_git_and_harness_dirs(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    outside = tmp_path / "outside.txt"
    await _init_repo(repo, outside)
    app = create_app(repo)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws = (await client.get("/api/health")).json()["active_workspace_id"]
        for blocked in (".git/config", ".GIT/HEAD", ".harness/prompts/x.md"):
            res = await client.get(
                f"/api/workspaces/{ws}/file", params={"path": blocked}, headers=DESKTOP_HEADERS
            )
            assert res.status_code == 403


async def test_workspace_files_worktree_resolution(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    outside = tmp_path / "outside.txt"
    await _init_repo(repo, outside)
    wt_mgr = WorktreeManager(repo)
    wt_info = await wt_mgr.create_worktree("wt-preview")
    await asyncio.to_thread(
        (Path(wt_info.worktree_path) / "wt_only.ts").write_text,
        "export const wt = 1;\n",
        encoding="utf-8",
    )

    app = create_app(repo)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws = (await client.get("/api/health")).json()["active_workspace_id"]
        files_url, file_url = f"/api/workspaces/{ws}/files", f"/api/workspaces/{ws}/file"
        wt_files = await client.get(
            files_url,
            params={"worktree_id": "wt-preview"},
            headers=DESKTOP_HEADERS,
        )
        assert wt_files.status_code == 200
        names = {item["name"] for item in wt_files.json()["entries"]}
        assert "wt_only.ts" in names

        wt_file = await client.get(
            file_url,
            params={"path": "wt_only.ts", "worktree_id": "wt-preview"},
            headers=DESKTOP_HEADERS,
        )
        assert wt_file.status_code == 200
        assert wt_file.json()["language_hint"] == "typescript"
        assert "wt = 1" in wt_file.json()["content"]

        missing_wt = await client.get(
            files_url,
            params={"worktree_id": "wt-missing"},
            headers=DESKTOP_HEADERS,
        )
        assert missing_wt.status_code == 404


async def test_workspace_files_symlink_loop_and_sensitive_link_name(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    outside = tmp_path / "outside.txt"
    await _init_repo(repo, outside)
    loop_ab = await asyncio.to_thread(_try_symlink_sync, repo / "loop_a", repo / "loop_b")
    loop_ba = await asyncio.to_thread(_try_symlink_sync, repo / "loop_b", repo / "loop_a")
    sens_alias = await asyncio.to_thread(
        _try_symlink_sync, repo / ".env.alias", repo / "src" / "main.py"
    )
    app = create_app(repo)

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws = (await client.get("/api/health")).json()["active_workspace_id"]
        files_url, file_url = f"/api/workspaces/{ws}/files", f"/api/workspaces/{ws}/file"
        if loop_ab and loop_ba:
            list_res = await client.get(files_url, headers=DESKTOP_HEADERS)
            assert list_res.status_code == 200
            names = {item["name"] for item in list_res.json()["entries"]}
            assert "loop_a" not in names
            assert "loop_b" not in names
            loop_res = await client.get(
                file_url, params={"path": "loop_a"}, headers=DESKTOP_HEADERS
            )
            assert loop_res.status_code == 404

        if sens_alias:
            list_res = await client.get(files_url, headers=DESKTOP_HEADERS)
            assert list_res.status_code == 200
            entries = {item["name"]: item for item in list_res.json()["entries"]}
            assert entries[".env.alias"]["is_sensitive"] is True
            alias_res = await client.get(
                file_url, params={"path": ".env.alias"}, headers=DESKTOP_HEADERS
            )
            assert alias_res.status_code == 200
            assert alias_res.json()["redacted"] is True
            assert alias_res.json()["content"] is None
