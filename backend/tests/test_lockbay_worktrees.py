"""Compare all four existing Worktree routes and both lanes' real Git effects."""

import asyncio
import os
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
from tests.lockbay_servers import daemon_binary, python_server, rust_server
from tests.worktree_fixtures import init_repo, link_dir

from core.git_ops import run_git
from core.open_workspaces_store import compute_workspace_id
from core.worktree import WorktreeManager


async def _clone(source: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    await run_git(
        dest.parent, ("clone", "--quiet", "-c", "core.autocrlf=false", str(source), str(dest))
    )
    await run_git(dest, ("config", "user.name", "Test"))
    await run_git(dest, ("config", "user.email", "t@local"))
    (dest / "node_modules/pkg").mkdir(parents=True)
    (dest / "node_modules/pkg/keep").write_bytes(b"main modules")
    (dest / ".env.local").write_bytes(b"fixture env")


async def _stage_fixture(wt: Path) -> None:
    (wt / "README.md").write_bytes(b"edited\n")
    (wt / "extra file.txt").write_bytes(b"new\n")
    (wt / ".env.example").write_bytes(b"SETTING=public-template\n")
    (wt / ".env.production").write_bytes(b"SETTING=private-fixture\n")
    (wt / "signing.KEY").write_bytes(b"private-fixture\n")
    await run_git(wt, ("add", "-f", ".env.example", ".env.production", "signing.KEY"))


async def _scenario(c: httpx.AsyncClient, repo: Path, wt: Path) -> list[object]:
    results: list[object] = []

    def check(response: httpx.Response, status: int) -> dict[str, Any]:
        assert response.status_code == status, (response.url, response.text)
        b = cast(dict[str, Any], response.json())
        results.append(b)
        return b

    route = "worktrees/agent-1"
    for url in (route + "/diff", "agents/agent-1/diff"):
        assert check(await c.get(url), 200)["diff"] == ""
    no_op = check(await c.post(route + "/merge"), 200)
    assert no_op["merged"] is False
    assert (wt / "node_modules").samefile(repo / "node_modules")
    assert (wt / ".env.local").read_bytes() == b"fixture env"
    await _stage_fixture(wt)
    (repo / ".harness/env-links/agent-1.json").write_bytes(b"{truncated")
    assert (repo / "README.md").read_bytes() != b"edited\n"
    expected = check(await c.get(route + "/diff"), 200)
    assert {entry["path"] for entry in expected["files"]} == {
        "README.md",
        "extra file.txt",
        ".env.example",
    }
    assert expected == check(await c.get("agents/agent-1/diff"), 200)
    assert "public-template" in expected["diff"]
    assert "fixture env" not in expected["diff"] and "private-fixture" not in expected["diff"]
    res = check(await c.get("file", params={"path": "README.md", "worktree_id": "agent-1"}), 200)
    assert res["mtime_ns"] == (wt / "README.md").stat().st_mtime_ns
    res["mtime_ns"] = "<verified filesystem mtime>"
    wt_save = check(
        await c.put(
            "file",
            json={
                "path": "README.md",
                "worktree_id": "agent-1",
                "content": "edited twice\n",
                "expected_etag": res["etag"],
            },
        ),
        200,
    )
    assert wt_save["mtime_ns"] == (wt / "README.md").stat().st_mtime_ns
    wt_save["mtime_ns"] = "<verified filesystem mtime>"
    assert "extra file.txt" in {
        e["name"]
        for e in check(await c.get("files", params={"worktree_id": "agent-1"}), 200)["entries"]
    }
    (repo / "README.md").write_bytes(b"dirty main\n")
    check(await c.post(route + "/merge"), 409)
    await run_git(repo, ("restore", "README.md"))
    merged = check(await c.post(route + "/merge"), 200)
    assert (
        merged["merged"]
        and merged["merge_commit"] == (await run_git(repo, ("rev-parse", "HEAD")))[1].strip()
    )
    merged["merge_commit"] = "<verified merge HEAD>"
    assert (repo / "README.md").read_bytes() == b"edited twice\n"
    assert (repo / "extra file.txt").read_bytes() == b"new\n"
    assert (repo / ".env.example").read_bytes() == b"SETTING=public-template\n"
    assert not (repo / ".env.production").exists()
    assert not (repo / "signing.KEY").exists()
    assert (wt / "node_modules").samefile(repo / "node_modules")
    assert not (await run_git(repo, ("ls-files", ".env.local", "node_modules")))[1]
    check(await c.delete(route), 200)
    assert not await asyncio.to_thread(os.path.lexists, wt)
    assert not (repo / ".harness/env-links/agent-1.json").exists()
    assert (
        await run_git(
            repo, ("show-ref", "--verify", "--quiet", "refs/heads/harness/agent-1"), False
        )
    )[0] != 0
    check(await c.get(route + "/diff"), 404)
    check(await c.delete(route), 200)
    assert (repo / "node_modules/pkg/keep").read_bytes() == b"main modules"
    assert (repo / ".env.local").read_bytes() == b"fixture env"
    return results


async def test_worktree_wire_and_git_effects(tmp_path: Path) -> None:
    source = tmp_path / "source"
    await init_repo(source)
    records: list[list[object]] = []
    for lane in ("python", "rust"):
        # A linked checkout's .git file embeds its parent path. Equal-length lanes
        # preserve the actual size in the file-list contract without masking it.
        repo = tmp_path / ("lane-a" if lane == "python" else "lane-b") / "repo"
        await _clone(source, repo)
        managed = await WorktreeManager(repo).create_worktree("agent-1")
        server = (
            python_server(repo, tmp_path / "py-state")
            if lane == "python"
            else rust_server(await daemon_binary(), repo, tmp_path / "rs-state")
        )
        async with (
            server as origin,
            httpx.AsyncClient(
                base_url=f"{origin}/api/workspaces/{compute_workspace_id(repo)}/",
                headers={"X-Harness-Client": "desktop-ui"},
                trust_env=False,
                timeout=30,
            ) as c,
        ):
            records.append(await _scenario(c, repo, Path(managed.worktree_path)))
    assert records[1] == records[0]


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_foreign_directory_or_locked_registration_is_not_authority(
    tmp_path: Path, lane: str
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    managed = await WorktreeManager(repo).create_worktree("locked-id")
    work = Path(managed.worktree_path)
    (work / "keep").write_bytes(b"retained")
    await run_git(repo, ("worktree", "lock", str(work)))
    outside = tmp_path / "external"
    outside.mkdir()
    (outside / "keep").write_bytes(b"untouched")
    await link_dir(work / "foreign", outside)
    server = (
        python_server(repo, tmp_path / "state")
        if lane == "python"
        else rust_server(await daemon_binary(), repo, tmp_path / "state")
    )
    async with (
        server as origin,
        httpx.AsyncClient(
            base_url=origin, headers={"X-Harness-Client": "desktop-ui"}, trust_env=False
        ) as c,
    ):
        url = f"/api/workspaces/{compute_workspace_id(repo)}/worktrees/locked-id"
        for locked in (True, False):
            if not locked:
                await run_git(repo, ("worktree", "unlock", str(work)))
            r = await c.delete(url)
            assert r.status_code == 409 and r.json()["code"] == "CONFLICT", r.text
            assert (work / "keep").read_bytes() == b"retained" and (
                outside / "keep"
            ).read_bytes() == b"untouched"
    assert await asyncio.to_thread((work / "foreign").samefile, outside)
