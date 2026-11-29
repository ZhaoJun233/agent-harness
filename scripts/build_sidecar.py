"""解析 Rust 目标三元组并调用 PyInstaller 打包单文件 Python Sidecar。"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import os
import platform
import shutil
import struct
import sys
import sysconfig
from collections.abc import Mapping
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = REPO_ROOT / "backend"
BINARIES_DIR = REPO_ROOT / "src-tauri" / "binaries"
PYINSTALLER_WORK_DIR = BACKEND_DIR / "build" / "pyinstaller"
SIDECAR_BASENAME = "agent-harness-backend"
MIN_BINARY_BYTES = 1024 * 1024
BYTES_PER_MIB = 1024 * 1024
POINTER_BYTES_32 = 4
HIDDEN_IMPORTS = (
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.httptools_impl",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_sansio_impl",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
    "websockets",
    "aiosqlite",
)


def parse_host_triple(rustc_stdout: str) -> str:
    for line in rustc_stdout.splitlines():
        if line.startswith("host:"):
            triple = line.split(":", 1)[1].strip()
            if triple:
                return triple
    raise RuntimeError("Failed to parse host triple from `rustc -vV` output")


def sidecar_filename(triple: str) -> str:
    suffix = ".exe" if "windows" in triple.lower() else ""
    return f"{SIDECAR_BASENAME}-{triple}{suffix}"


def build_pyinstaller_args(triple: str, is_windows: bool) -> list[str]:
    args = [
        "--onefile",
        "--clean",
        "--noconfirm",
        "--name",
        f"{SIDECAR_BASENAME}-{triple}",
        "--distpath",
        str(BINARIES_DIR),
        "--workpath",
        str(PYINSTALLER_WORK_DIR),
        "--specpath",
        str(PYINSTALLER_WORK_DIR),
        "--paths",
        str(BACKEND_DIR),
    ]
    for module_name in HIDDEN_IMPORTS:
        args.extend(["--hidden-import", module_name])
    if is_windows:
        args.extend(["--collect-all", "winpty"])
    else:
        args.extend(["--hidden-import", "ptyprocess"])
    args.append(str(BACKEND_DIR / "main.py"))
    return args


def validate_target_triple_os(triple: str, current_platform: str = sys.platform) -> None:
    lowered = triple.lower()
    if current_platform == "win32" and "windows" not in lowered:
        raise RuntimeError(
            f"Cross-OS PyInstaller build is unsupported: {triple} on {current_platform}"
        )
    if current_platform == "darwin" and "apple-darwin" not in lowered:
        raise RuntimeError(
            f"Cross-OS PyInstaller build is unsupported: {triple} on {current_platform}"
        )
    if current_platform.startswith("linux") and "linux" not in lowered:
        raise RuntimeError(
            f"Cross-OS PyInstaller build is unsupported: {triple} on {current_platform}"
        )


def _interpreter_arch() -> str:
    platform_tag = sysconfig.get_platform().lower()
    if sys.platform == "win32":
        return {"win-amd64": "x86_64", "win32": "i686", "win-arm64": "aarch64"}.get(
            platform_tag, platform_tag
        )
    machine = platform.machine().lower()
    if struct.calcsize("P") == POINTER_BYTES_32 and machine in {
        "x86_64",
        "amd64",
        "i386",
        "i486",
        "i586",
    }:
        return "i686"
    return {"arm64": "aarch64", "amd64": "x86_64", "armv7l": "armv7"}.get(machine, machine)


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    extra_bins = [
        str(Path(sys.executable).resolve().parent),
        str(Path.home() / ".cargo" / "bin"),
    ]
    env["PATH"] = os.pathsep.join([*extra_bins, env.get("PATH", "")])
    return env


async def detect_host_triple(env: Mapping[str, str]) -> str:
    rustc = shutil.which("rustc", path=env.get("PATH"))
    if rustc is None:
        raise RuntimeError("`rustc` not found in PATH or ~/.cargo/bin")
    proc = await asyncio.create_subprocess_exec(
        rustc,
        "-vV",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=dict(env),
    )
    stdout_bytes, stderr_bytes = await proc.communicate()
    if proc.returncode != 0:
        err = stderr_bytes.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"`rustc -vV` failed: {err}")
    return parse_host_triple(stdout_bytes.decode("utf-8", errors="replace"))


def _verify_artifact_sync(target_path: Path) -> int:
    if not target_path.is_file():
        return 0
    return target_path.stat().st_size


def _cleanup_work_dir_sync(work_dir: Path) -> None:
    if work_dir.exists():
        shutil.rmtree(work_dir, ignore_errors=True)


async def build_sidecar(target_triple: str | None) -> int:
    env = _build_env()
    triple = target_triple or await detect_host_triple(env)
    validate_target_triple_os(triple, sys.platform)
    arch = _interpreter_arch()
    if triple.partition("-")[0] != arch:
        raise RuntimeError(
            f"Target architecture does not match packaging Python ({arch}): {triple}"
        )
    if importlib.util.find_spec("PyInstaller") is None:
        raise RuntimeError(
            "PyInstaller is not installed in the active Python. "
            "Run: uv run --project backend --no-dev --group packaging "
            "python scripts/build_sidecar.py"
        )
    is_windows = "windows" in triple.lower()
    pyi_args = build_pyinstaller_args(triple, is_windows)
    cmd = [sys.executable, "-m", "PyInstaller"]
    print(f"==> Building sidecar for {triple}...", flush=True)
    proc = await asyncio.create_subprocess_exec(*cmd, *pyi_args, cwd=str(REPO_ROOT), env=env)
    code = await proc.wait()
    if code != 0:
        return code
    artifact = BINARIES_DIR / sidecar_filename(triple)
    size = await asyncio.to_thread(_verify_artifact_sync, artifact)
    if size < MIN_BINARY_BYTES:
        print(f"[FAIL] Sidecar artifact missing or invalid: {artifact}", file=sys.stderr)
        return 1
    await asyncio.to_thread(_cleanup_work_dir_sync, PYINSTALLER_WORK_DIR)
    size_mib = size / BYTES_PER_MIB
    print(f"[OK] Built sidecar: {artifact} ({size_mib:.2f} MiB)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Agent Harness Python Sidecar")
    parser.add_argument("--target-triple", default=None)
    args = parser.parse_args()
    return asyncio.run(build_sidecar(args.target_triple))


if __name__ == "__main__":
    raise SystemExit(main())
