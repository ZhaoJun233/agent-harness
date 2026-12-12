"""构建并引导纯 Rust lockbayd 守护进程用于本地开发。"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from collections.abc import Awaitable, Callable
from pathlib import Path

TOKEN_WAIT_TIMEOUT_SEC = 15.0
TOKEN_POLL_INTERVAL_SEC = 0.1


async def build_daemon(cargo: str, root: Path, env: dict[str, str]) -> str:
    proc = await asyncio.create_subprocess_exec(
        cargo,
        "build",
        "--locked",
        "--bin",
        "lockbayd",
        "--message-format=json-render-diagnostics",
        cwd=root,
        env=env,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await proc.communicate()
    except BaseException:
        if proc.returncode is None:
            proc.kill()
        await asyncio.shield(proc.wait())
        raise
    if proc.returncode != 0:
        raise RuntimeError("lockbayd build failed")
    for line in stdout.splitlines():
        msg = json.loads(line)
        if msg.get("reason") == "compiler-artifact" and msg["target"]["name"] == "lockbayd":
            binary = msg.get("executable")
            if isinstance(binary, str):
                return binary
    raise RuntimeError("Cargo did not report a lockbayd executable")


def resolve_daemon_data_dir(env: dict[str, str]) -> Path:
    """解析 lockbayd 数据目录，优先读取 LOCKBAY_DATA_DIR，回退 HARNESS_DATA_DIR 与 ~/.lockbay。"""
    explicit = env.get("LOCKBAY_DATA_DIR") or env.get("HARNESS_DATA_DIR")
    if explicit and explicit.strip():
        return Path(explicit)
    return Path.home() / ".lockbay"


def _read_token_file(token_path: Path) -> str | None:
    if not token_path.is_file():
        return None
    raw = token_path.read_text(encoding="utf-8").strip()
    return raw if raw else None


def read_current_token(env: dict[str, str]) -> str | None:
    """在拉起新 lockbayd 之前读取磁盘上已有的旧令牌，用于区分重启后的新令牌。"""
    return _read_token_file(resolve_daemon_data_dir(env) / "daemon.token")


async def wait_for_daemon_token(
    proc: asyncio.subprocess.Process | None,
    data_dir: Path,
    is_healthy: Callable[[], Awaitable[bool]],
    previous_token: str | None = None,
    timeout_sec: float = TOKEN_WAIT_TIMEOUT_SEC,
) -> str:
    """等待 lockbayd 端口健康就绪且 daemon.token 已轮换为新令牌（复用实例时直接读取当前令牌）。"""
    token_path = data_dir / "daemon.token"
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_sec
    while loop.time() < deadline:
        if proc is not None and proc.returncode is not None:
            raise RuntimeError(f"lockbayd exited early with code {proc.returncode}")
        if await is_healthy():
            token = await asyncio.to_thread(_read_token_file, token_path)
            if token is not None and (previous_token is None or token != previous_token):
                return token
        await asyncio.sleep(TOKEN_POLL_INTERVAL_SEC)
    raise RuntimeError(f"Timed out waiting for rotated daemon token at {token_path}")


async def prepare_rust_cmd(
    cargo: str, root: Path, env: dict[str, str], compat_no_auth: bool
) -> list[str]:
    cmd = [await build_daemon(cargo, root, env)]
    if compat_no_auth:
        cmd.append("--compat-no-auth")
    cmd.extend(["--ephemeral-parent-pid", str(os.getpid())])
    return cmd


async def inject_dev_token(
    proc: asyncio.subprocess.Process | None,
    env: dict[str, str],
    fe_env: dict[str, str],
    is_healthy: Callable[[], Awaitable[bool]],
    previous_token: str | None = None,
) -> None:
    token = await wait_for_daemon_token(
        proc, resolve_daemon_data_dir(env), is_healthy, previous_token
    )
    fe_env["LOCKBAY_DEV_TOKEN"] = token


async def build_backend_cmd(
    args: argparse.Namespace,
    env: dict[str, str],
    repo_root: Path,
    cargo_bin: str,
) -> list[str]:
    cmd = await prepare_rust_cmd(cargo_bin, repo_root, env, bool(args.compat_no_auth))
    cmd.extend(["--host", str(args.host), "--port", str(args.port), "--allow-dev-origin"])
    if args.workspace:
        cmd.extend(["--workspace", str(args.workspace)])
    return cmd
