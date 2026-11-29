"""前端 TypeScript/TSX AST 参数/方法预算与 Tauri 调试构建判定静态门禁测试。"""

from __future__ import annotations

import ast
import asyncio
import sys
from pathlib import Path

import pytest
from tests.test_architecture import REPO_ROOT, iter_source_files

BLOCKING_PATH_METHODS = frozenset(
    {
        "mkdir",
        "write_text",
        "write_bytes",
        "read_text",
        "read_bytes",
        "unlink",
        "rmdir",
        "open",
    }
)
BLOCKING_MODULE_CALLS = frozenset(
    {
        ("shutil", "rmtree"),
        ("os", "unlink"),
        ("os", "replace"),
    }
)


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


def _blocking_call_label(node: ast.Call) -> str | None:
    if not isinstance(node.func, ast.Attribute):
        return None
    attr = node.func.attr
    if isinstance(node.func.value, ast.Name):
        mod = node.func.value.id
        if (mod, attr) in BLOCKING_MODULE_CALLS:
            return f"{mod}.{attr}"
        if mod in {"os", "self", "shutil"}:
            return None
    if attr in BLOCKING_PATH_METHODS:
        return attr
    return None


def _find_blocking_path_calls(fn_node: ast.AsyncFunctionDef) -> list[str]:
    hits: list[str] = []

    def _visit(node: ast.AST) -> None:
        if isinstance(node, ast.FunctionDef):
            return
        if isinstance(node, ast.Call):
            label = _blocking_call_label(node)
            if label is not None:
                hits.append(f"{fn_node.name}:{node.lineno}:{label}")
        for child in ast.iter_child_nodes(node):
            _visit(child)

    for stmt in fn_node.body:
        _visit(stmt)
    return hits


def test_blocking_io_detector_catches_shutil_os_and_path_open() -> None:
    sample = (
        "async def bad(p):\n"
        "    shutil.rmtree(p)\n"
        "    os.unlink(p)\n"
        "    os.replace(p, p)\n"
        "    p.open('r')\n"
        "    await asyncio.to_thread(shutil.rmtree, p)\n"
        "    def _sync():\n"
        "        os.unlink(p)\n"
    )
    tree = ast.parse(sample)
    fn = tree.body[0]
    assert isinstance(fn, ast.AsyncFunctionDef)
    hits = _find_blocking_path_calls(fn)
    assert [item.rsplit(":", 1)[1] for item in hits] == [
        "shutil.rmtree",
        "os.unlink",
        "os.replace",
        "open",
    ]


def test_async_functions_do_not_call_blocking_path_methods() -> None:
    targets = [
        p
        for sub in ("models", "db", "core", "api")
        for p in iter_source_files(REPO_ROOT / "backend" / sub, (".py",))
    ]
    targets.append(REPO_ROOT / "backend" / "main.py")
    targets.extend(iter_source_files(REPO_ROOT / "scripts", (".py",)))
    violations: list[str] = []
    for path in targets:
        rel = path.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef):
                violations.extend(f"{rel}:{hit}" for hit in _find_blocking_path_calls(node))
    assert not violations, f"Blocking Path I/O inside async def: {violations}"
