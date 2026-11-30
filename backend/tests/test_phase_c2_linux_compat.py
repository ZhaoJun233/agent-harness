"""Linux CDP 浏览器探测优先级、符号链接保留与 /dev/shm 兼容标志回归测试。"""

from __future__ import annotations

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace

import pytest

from core import cdp_browser


def test_linux_browser_detection_priority_cwd_guard_and_symlink_argv0(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cwd_dir, snap_dir, deb_dir = tmp_path / "cwd", tmp_path / "snap", tmp_path / "deb"
    for folder in (cwd_dir, snap_dir, deb_dir):
        folder.mkdir()
    monkeypatch.chdir(cwd_dir)

    spoofed_chrome = cwd_dir / "google-chrome"
    spoofed_chrome.write_text("#!/bin/sh\n", encoding="utf-8")
    snap_target = tmp_path / "snap-dispatcher"
    snap_target.write_text("#!/bin/sh\n", encoding="utf-8")
    snap_chromium = snap_dir / "chromium"
    created_symlink = False
    with suppress(OSError):
        snap_chromium.symlink_to(snap_target)
        created_symlink = True
    if not created_symlink:
        snap_chromium.write_text("#!/bin/sh\n", encoding="utf-8")
    edge_bin = deb_dir / "microsoft-edge"
    chrome_bin = deb_dir / "google-chrome"
    for item in (spoofed_chrome, snap_target, snap_chromium, edge_bin, chrome_bin):
        if not item.is_symlink():
            item.write_text("#!/bin/sh\n", encoding="utf-8")
            with suppress(OSError):
                item.chmod(0o755)

    monkeypatch.setattr(cdp_browser, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setenv(
        "PATH", os.pathsep.join(["", ".", str(cwd_dir), str(snap_dir), str(deb_dir)])
    )
    found = cdp_browser.detect_local_browser_sync()
    assert found is not None
    assert found.name == "Google Chrome"
    assert Path(found.path) == chrome_bin.resolve()

    chrome_bin.unlink()
    edge_bin.unlink()
    found_chromium = cdp_browser.detect_local_browser_sync()
    assert found_chromium is not None and found_chromium.name == "Chromium"
    if created_symlink:
        assert Path(found_chromium.path).name == "chromium"
        assert found_chromium.path != str(snap_target.resolve())


async def test_linux_launch_passes_disable_dev_shm_usage_without_disabling_sandbox(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen_args: list[tuple[object, ...]] = []

    async def _fake_exec(*args: object, **_kwargs: object) -> object:
        seen_args.append(args)
        return SimpleNamespace(pid=1234, returncode=None)

    monkeypatch.setattr(cdp_browser.os, "name", "posix")
    monkeypatch.setattr(cdp_browser, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", _fake_exec)

    binary = cdp_browser.BrowserBinary(name="Google Chrome", path="/usr/bin/google-chrome")
    await cdp_browser.launch_headless_browser(binary, tmp_path / "profile")
    assert len(seen_args) == 1
    assert "--disable-dev-shm-usage" in seen_args[0]
    assert "--no-sandbox" not in seen_args[0]
