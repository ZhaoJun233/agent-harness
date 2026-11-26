"""前端 TypeScript/TSX AST 参数/方法预算与 Tauri 调试构建判定静态门禁测试。"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
from tests.test_architecture import REPO_ROOT


async def _run_node_budget(args: tuple[str, ...]) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        "node",
        str(REPO_ROOT / "scripts" / "check_ts_budgets.mjs"),
        *args,
        cwd=str(REPO_ROOT),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, err = await proc.communicate()
    return proc.returncode or 0, err.decode("utf-8", errors="replace")


async def test_ts_ast_budgets_gate_passes_and_rejects_violations(tmp_path: Path) -> None:
    ok_code, ok_err = await _run_node_budget(())
    assert ok_code == 0, ok_err

    bad_dir = tmp_path / "bad_ts"
    await asyncio.to_thread(bad_dir.mkdir)
    await asyncio.to_thread(
        (bad_dir / "bad.ts").write_text,
        "export function tooMany(a: number, b: number, c: number, d: number, e: number, f: number) "
        "{ return a + b + c + d + e + f; }\n"
        "export class TooManyMethods {\n"
        "  a() {} b() {} c() {} d() {} e() {} f() {}\n"
        "}\n",
        encoding="utf-8",
    )
    bad_code, bad_err = await _run_node_budget((str(bad_dir),))
    assert bad_code != 0
    assert "tooMany" in bad_err
    assert "TooManyMethods" in bad_err


def test_tauri_lib_uses_is_dev_instead_of_debug_assertions() -> None:
    lib_rs = (REPO_ROOT / "src-tauri" / "src" / "lib.rs").read_text(encoding="utf-8")
    assert "debug_assertions" not in lib_rs
    assert "tauri::is_dev()" in lib_rs
    assert sys.version_info >= (3, 12)
    assert pytest.__version__
