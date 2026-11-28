"""跨阶段一键质量门禁与源码物理体量静态扫描脚本。"""

from __future__ import annotations

import ast
import asyncio
import os
import shutil
import sys
from collections.abc import Sequence
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MAX_FILE_LINES = 250
MAX_PUBLIC_METHODS = 5
MAX_FUNC_ARGS = 5
IGNORED_PARTS = frozenset(
    {
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        "node_modules",
        "dist",
        "build",
        "target",
        ".pytest_cache",
        ".ruff_cache",
        ".harness",
    }
)
PROPERTY_NAMES = frozenset({"property", "cached_property"})


def _iter_files(base: Path, suffixes: tuple[str, ...]) -> list[Path]:
    if not base.is_dir():
        return []
    matched: list[Path] = []
    for path in base.rglob("*"):
        if path.is_file() and path.suffix in suffixes and not (set(path.parts) & IGNORED_PARTS):
            matched.append(path)
    return sorted(matched)


def _is_property(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for dec in node.decorator_list:
        if isinstance(dec, ast.Name) and dec.id in PROPERTY_NAMES:
            return True
        if isinstance(dec, ast.Attribute) and dec.attr in PROPERTY_NAMES:
            return True
    return False


def _total_params(node: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    args = node.args
    variadic = int(args.vararg is not None) + int(args.kwarg is not None)
    return len(args.posonlyargs) + len(args.args) + len(args.kwonlyargs) + variadic


def _check_python_ast(rel: str, source: str) -> list[str]:
    errors: list[str] = []
    tree = ast.parse(source, filename=rel)
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef):
            methods = [
                item.name
                for item in node.body
                if isinstance(item, ast.FunctionDef | ast.AsyncFunctionDef)
                and not item.name.startswith("_")
                and not _is_property(item)
            ]
            if len(methods) > MAX_PUBLIC_METHODS:
                errors.append(
                    f"{rel}:{node.lineno} class {node.name} has {len(methods)} public methods"
                )
        elif isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            param_count = _total_params(node)
            if param_count > MAX_FUNC_ARGS:
                errors.append(f"{rel}:{node.lineno} func {node.name} has {param_count} params (>5)")
    return errors


def _scan_budgets() -> tuple[int, list[str]]:
    py_files = _iter_files(REPO_ROOT / "backend", (".py",)) + _iter_files(
        REPO_ROOT / "scripts", (".py",)
    )
    ts_files = [
        p
        for p in _iter_files(REPO_ROOT / "frontend" / "src", (".ts", ".tsx"))
        if not p.name.endswith(".d.ts")
    ]
    violations: list[str] = []
    for path in [*py_files, *ts_files]:
        rel = path.relative_to(REPO_ROOT).as_posix()
        source = path.read_text(encoding="utf-8")
        line_count = len(source.splitlines())
        if line_count > MAX_FILE_LINES:
            violations.append(f"{rel}: {line_count} lines exceeds {MAX_FILE_LINES}")
        if path.suffix == ".py":
            violations.extend(_check_python_ast(rel, source))
    return len(py_files) + len(ts_files), violations


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    py_bin = Path(sys.executable).resolve().parent
    venv_root = py_bin.parent
    if (venv_root / "pyvenv.cfg").is_file():
        env["VIRTUAL_ENV"] = str(venv_root)
    extra_bins = [
        str(py_bin),
        str(Path.home() / ".cargo" / "bin"),
    ]
    current_path = env.get("PATH", "")
    env["PATH"] = os.pathsep.join([*extra_bins, current_path])
    return env


def _resolve_cmd(binary: str, args: Sequence[str], env: dict[str, str]) -> list[str]:
    # Windows 下 pnpm/npx 等工具为 .cmd 包装脚本，create_subprocess_exec 需传入解析后的完整路径
    resolved = shutil.which(binary, path=env.get("PATH"))
    if resolved is None:
        raise RuntimeError(f"Required executable not found in PATH: {binary}")
    return [resolved, *args]


async def _exec_step(label: str, cmd: Sequence[str], cwd: Path, env: dict[str, str]) -> int:
    print(f"==> [{label}] {' '.join(cmd)}", flush=True)
    proc = await asyncio.create_subprocess_exec(*cmd, cwd=str(cwd), env=env)
    return await proc.wait()


def _collect_steps(env: dict[str, str]) -> list[tuple[str, list[str], Path]]:
    cfg = "backend/pyproject.toml"
    steps: list[tuple[str, list[str], Path]] = [
        (
            "ruff-check",
            _resolve_cmd("ruff", ["check", "backend", "scripts", "--config", cfg], env),
            REPO_ROOT,
        ),
        (
            "ruff-format",
            _resolve_cmd(
                "ruff",
                ["format", "--check", "backend", "scripts", "--config", cfg],
                env,
            ),
            REPO_ROOT,
        ),
        (
            "pyright",
            _resolve_cmd("pyright", ["--project", cfg, "backend", "scripts"], env),
            REPO_ROOT,
        ),
        ("pytest", _resolve_cmd("pytest", ["-v"], env), REPO_ROOT / "backend"),
    ]
    fe_dir = REPO_ROOT / "frontend"
    if (fe_dir / "package.json").is_file() and (fe_dir / "src").is_dir():
        tsc_args = (
            ["exec", "tsc", "-p", "tsconfig.app.json", "--noEmit"]
            if (fe_dir / "tsconfig.app.json").is_file()
            else ["exec", "tsc", "--noEmit"]
        )
        steps.append(("tsc", _resolve_cmd("pnpm", tsc_args, env), fe_dir))
        if (fe_dir / "tsconfig.test.json").is_file():
            test_tsc = ["exec", "tsc", "-p", "tsconfig.test.json", "--noEmit"]
            steps.append(("tsc-tests", _resolve_cmd("pnpm", test_tsc, env), fe_dir))
        has_tests = (fe_dir / "tests").is_dir()
        biome_targets = ["src", "tests"] if has_tests else ["src"]
        steps.append(
            ("biome", _resolve_cmd("pnpm", ["exec", "biome", "check", *biome_targets], env), fe_dir)
        )
        if has_tests:
            steps.append(("vitest", _resolve_cmd("pnpm", ["test"], env), fe_dir))
        steps.append(
            ("ts-budgets", _resolve_cmd("node", ["scripts/check_ts_budgets.mjs"], env), REPO_ROOT)
        )
        steps.append(("vite-build", _resolve_cmd("pnpm", ["exec", "vite", "build"], env), fe_dir))
    tauri_dir = REPO_ROOT / "src-tauri"
    if (tauri_dir / "Cargo.toml").is_file():
        steps.append(("cargo-check", _resolve_cmd("cargo", ["check"], env), tauri_dir))
    return steps


def _touch_placeholder_sync(target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        target.write_bytes(b"")
        if os.name != "nt":
            target.chmod(0o755)


async def _ensure_tauri_sidecar_placeholder(env: dict[str, str]) -> None:
    rustc = shutil.which("rustc", path=env.get("PATH"))
    if rustc is None:
        return
    try:
        proc = await asyncio.create_subprocess_exec(
            rustc,
            "-vV",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
    except OSError:
        return
    stdout_bytes, _ = await proc.communicate()
    if proc.returncode != 0:
        return
    for line in stdout_bytes.decode("utf-8", errors="replace").splitlines():
        if line.startswith("host:"):
            triple = line.split(":", 1)[1].strip()
            if triple:
                suffix = ".exe" if "windows" in triple.lower() else ""
                name = f"agent-harness-backend-{triple}{suffix}"
                target = REPO_ROOT / "src-tauri" / "binaries" / name
                await asyncio.to_thread(_touch_placeholder_sync, target)
            return


async def _run_steps(steps: Sequence[tuple[str, list[str], Path]], env: dict[str, str]) -> int:
    if any(label == "cargo-check" for label, _, _ in steps):
        await _ensure_tauri_sidecar_placeholder(env)
    for label, cmd, cwd in steps:
        code = await _exec_step(label, cmd, cwd, env)
        if code != 0:
            print(f"[FAIL] Step '{label}' failed with exit code {code}.", file=sys.stderr)
            return code
    return 0


def main() -> int:
    checked_count, violations = _scan_budgets()
    if violations:
        for item in violations:
            print(f"[BUDGET VIOLATION] {item}", file=sys.stderr)
        return 1
    print(f"[OK] Architecture scan passed ({checked_count} source files checked).")
    env = _build_env()
    steps = _collect_steps(env)
    exit_code = asyncio.run(_run_steps(steps, env))
    if exit_code == 0:
        print("[PASS] All active verification gates succeeded.")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
