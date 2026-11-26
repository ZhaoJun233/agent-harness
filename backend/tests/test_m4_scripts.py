"""Milestone 4 打包与开发启动脚本纯函数与 Rust 门禁正则回归测试。"""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import pytest
from tests.test_architecture_fe_rust import (
    RUST_STD_PROCESS_DISALLOWED_RE,
    assert_tauri_configs_valid,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_script(name: str) -> ModuleType:
    script_path = REPO_ROOT / "scripts" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"scripts_{name}", script_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_parse_host_triple_variants() -> None:
    mod = _load_script("build_sidecar")
    sample = "rustc 1.100.0\nhost: x86_64-pc-windows-msvc\nrelease: 1.100.0\n"
    assert mod.parse_host_triple(sample) == "x86_64-pc-windows-msvc"
    assert mod.parse_host_triple("host: aarch64-apple-darwin\n") == "aarch64-apple-darwin"
    assert mod.parse_host_triple("host: x86_64-unknown-linux-gnu\n") == "x86_64-unknown-linux-gnu"
    with pytest.raises(RuntimeError):
        mod.parse_host_triple("rustc 1.100.0\nrelease: 1.100.0\n")


def test_sidecar_filename_and_pyinstaller_args() -> None:
    mod = _load_script("build_sidecar")
    assert mod.sidecar_filename("x86_64-pc-windows-msvc") == (
        "agent-harness-backend-x86_64-pc-windows-msvc.exe"
    )
    assert mod.sidecar_filename("aarch64-apple-darwin") == (
        "agent-harness-backend-aarch64-apple-darwin"
    )

    win_args = mod.build_pyinstaller_args("x86_64-pc-windows-msvc", True)
    assert "--onefile" in win_args
    assert "--collect-all" in win_args and "winpty" in win_args
    assert "uvicorn.lifespan.on" in win_args

    posix_args = mod.build_pyinstaller_args("x86_64-unknown-linux-gnu", False)
    assert "--hidden-import" in posix_args and "ptyprocess" in posix_args
    assert "--collect-all" not in posix_args


def test_ensure_sidecar_placeholder_preserves_existing(tmp_path: Path) -> None:
    mod = _load_script("dev")
    triple = "x86_64-pc-windows-msvc"
    created = mod.ensure_sidecar_placeholder(tmp_path, triple)
    assert created.is_file()
    assert created.read_bytes() == b""

    payload = b"real-sidecar-binary"
    created.write_bytes(payload)
    preserved = mod.ensure_sidecar_placeholder(tmp_path, triple)
    assert preserved == created
    assert preserved.read_bytes() == payload


def test_rust_std_process_regex_only_allows_id() -> None:
    assert RUST_STD_PROCESS_DISALLOWED_RE.search("let pid = std::process::id();") is None
    assert RUST_STD_PROCESS_DISALLOWED_RE.search('std::process::Command::new("cmd")') is not None
    assert RUST_STD_PROCESS_DISALLOWED_RE.search("std::process::exit(1);") is not None
    assert RUST_STD_PROCESS_DISALLOWED_RE.search("use std::process;") is not None
    assert RUST_STD_PROCESS_DISALLOWED_RE.search("use std::process::id;") is not None


async def test_dev_rejects_invalid_port_and_sidecar_checks_pyinstaller(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dev_mod = _load_script("dev")
    ns = type("Args", (), {"web_only": True, "port": 0, "host": "127.0.0.1"})()
    with pytest.raises(RuntimeError, match="Port must be between"):
        await dev_mod._prepare_dev_env(ns)

    def _no_spec(_name: str) -> None:
        return None

    sidecar_mod = _load_script("build_sidecar")
    monkeypatch.setattr(importlib.util, "find_spec", _no_spec)
    with pytest.raises(RuntimeError, match="PyInstaller is not installed"):
        await sidecar_mod.build_sidecar(None)


def test_tauri_capability_gate_scans_extra_files_and_inline_caps(tmp_path: Path) -> None:
    src_tauri = REPO_ROOT / "src-tauri"
    for sub in ("capabilities",):
        (tmp_path / sub).mkdir(parents=True)
    for fname in ("Cargo.toml", "tauri.conf.json"):
        (tmp_path / fname).write_text((src_tauri / fname).read_text(encoding="utf-8"), "utf-8")
    (tmp_path / "capabilities" / "default.json").write_text(
        (src_tauri / "capabilities" / "default.json").read_text(encoding="utf-8"), "utf-8"
    )
    assert_tauri_configs_valid(tmp_path)

    extra = tmp_path / "capabilities" / "extra.json"
    extra.write_text('{"permissions": ["shell:allow-execute"]}', encoding="utf-8")
    with pytest.raises(AssertionError, match="WebView shell permission"):
        assert_tauri_configs_valid(tmp_path)
    extra.unlink()

    conf = tmp_path / "tauri.conf.json"
    conf.write_text(
        conf.read_text(encoding="utf-8").replace(
            '"security": {',
            '"security": {"capabilities": [{"permissions": ["shell:allow-spawn"]}],',
        ),
        encoding="utf-8",
    )
    with pytest.raises(AssertionError, match="WebView shell permission"):
        assert_tauri_configs_valid(tmp_path)
