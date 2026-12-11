"""Black-box file contract, including observable disk effects on both servers."""

import asyncio
import hashlib
import os
import stat
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from tests.lockbay_servers import daemon_binary, python_server, rust_server
from tests.worktree_fixtures import init_repo, link_dir

from core.open_workspaces_store import compute_workspace_id


def _seed(repo: Path) -> None:
    for name, raw in (
        ("src/note.txt", b"old\n"),
        ("src/mixed.md", b"a\r\nb\rc\n"),
        ("src/.EnVdir/settings", b"private"),
        ("src/dir.PeM/n.txt", b"private"),
        ("src/k.KEY", b"private"),
        ("src/.envrc", b"private"),
        ("src/bad.bin", b"\xff\x00"),
        ("src/large.txt", b"a" * 524289),
        ("src/lines.txt", b"n\r\n" * 5001),
        ("src/ro.txt", b"ro"),
    ):
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
    (repo / "src/ro.txt").chmod(stat.S_IREAD)


def _stamp(body: dict[str, Any], path: Path) -> None:
    if "mtime_ns" in body:
        assert body["mtime_ns"] == path.stat().st_mtime_ns
        body["mtime_ns"] = "<verified disk timestamp>"


@asynccontextmanager
async def files_client(origin: str, repo: Path):
    root = f"{origin}/api/workspaces/{compute_workspace_id(repo)}"
    async with httpx.AsyncClient(
        base_url=root + "/", headers={"X-Harness-Client": "desktop-ui"}, trust_env=False
    ) as client:
        yield client


async def _exchange(client: httpx.AsyncClient, repo: Path) -> list[object]:
    rows: list[object] = []

    async def check(res: httpx.Response, code: int, rel: str = "") -> dict[str, Any]:
        assert res.status_code == code, (res.url, res.text)
        body = res.json()
        if rel:
            await asyncio.to_thread(_stamp, body, repo / rel)
        rows.append((code, body))
        return body

    listing = await check(await client.get("files", params={"path": "src"}), 200)
    assert "outside" not in {e["name"] for e in listing["entries"]}
    for rel in (
        "src/note.txt",
        "src/mixed.md",
        "src/.EnVdir/settings",
        "src/dir.PeM/n.txt",
        "src/k.KEY",
        "src/.envrc",
        "src/bad.bin",
        "src/large.txt",
        "src/lines.txt",
        "inside/note.txt",
    ):
        body = await check(await client.get("file", params={"path": rel}), 200, rel)
        if "private" in str(body):
            raise AssertionError("fixture secret appeared in response")
        if rel.startswith("inside/"):
            assert body["readonly_reason"] == "symlink"
    for path in (
        "../outside",
        "C:/Windows",
        "a:stream",
        "src/CoN.txt",
        ".GIT/config",
        ".LOCKBAY/a",
        "src/x.",
        "src/outside/keep",
    ):
        await check(await client.get("file", params={"path": path}), 403)
    await check(await client.get("file"), 400)
    await check(await client.get("file", params={"path": "absent"}), 404)
    for rel, code in (
        ("src/k.KEY", 403),
        ("inside/note.txt", 403),
        ("src/outside/keep", 403),
        ("src/ro.txt", 403),
        ("src/bad.bin", 400),
        ("src/missing", 404),
        ("src", 400),
    ):
        await check(
            await client.put("file", json={"path": rel, "content": "z", "force_overwrite": True}),
            code,
        )
    name = "src/note.txt"
    original = hashlib.sha256(b"old\n").hexdigest()
    for etag in (None, "obsolete"):
        await check(
            await client.put(
                "file", json={"path": name, "content": "not written", "expected_etag": etag}
            ),
            409,
        )
    content = "三\r\nsecond\u2028third\n"
    saved = await check(
        await client.put(
            "file", json={"path": name, "content": content, "expected_etag": original}
        ),
        200,
        name,
    )
    assert (
        saved["etag"] == hashlib.sha256(content.encode()).hexdigest() and saved["line_count"] == 3
    )
    assert (repo / name).read_bytes() == content.encode()
    await check(
        await client.put(
            "file", json={"path": name, "content": "nul\x00", "force_overwrite": True}
        ),
        400,
    )
    payload = {"path": name, "content": "final", "expected_etag": saved["etag"]}
    race = await asyncio.gather(client.put("file", json=payload), client.put("file", json=payload))
    for res, code in zip(sorted(race, key=lambda r: r.status_code), (200, 409), strict=True):
        await check(res, code, name)
    await check(
        await client.put("file", json={"path": name, "content": "forced", "force_overwrite": True}),
        200,
        name,
    )
    assert not list((repo / "src").glob(".*-edit-*.tmp"))
    return rows


async def test_file_wire_and_confined_atomic_save(tmp_path: Path) -> None:
    records: list[list[object]] = []
    for lane in ("python", "rust"):
        repo = tmp_path / lane / "repo"
        await init_repo(repo)
        await asyncio.to_thread(_seed, repo)
        outside = tmp_path / lane / "unrelated"
        outside.mkdir()
        (outside / "keep").write_bytes(b"sentinel")
        await link_dir(repo / "inside", repo / "src")
        await link_dir(repo / "src/outside", outside)
        server = (
            python_server(repo, tmp_path / "py-state")
            if lane == "python"
            else rust_server(await daemon_binary(), repo, tmp_path / "rust-state")
        )
        try:
            async with server as origin, files_client(origin, repo) as client:
                records.append(await _exchange(client, repo))
            assert (outside / "keep").read_bytes() == b"sentinel"
        finally:
            os.chmod(repo / "src/ro.txt", stat.S_IREAD | stat.S_IWRITE)
    assert records[1] == records[0]
