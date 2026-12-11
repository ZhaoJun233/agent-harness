"""Local-only path and executable discovery. Probing a filename never executes it."""

from __future__ import annotations

import os
import shutil
from contextlib import suppress
from pathlib import Path

from models.errors import ErrorCode, HarnessError

MAX_REDIRECTS = 40


def safe_path_dirs(path_var: str | None) -> list[Path]:
    cwd = Path.cwd().resolve()
    dirs: list[Path] = []
    for raw in (path_var or "").split(os.pathsep):
        path = Path(raw.strip().strip('"'))
        if path.is_absolute():
            with suppress(OSError, RuntimeError):
                if path.resolve() != cwd and path.is_dir():
                    dirs.append(path)
    return dirs


def find_cli(name: str, path_var: str | None) -> str | None:
    path = Path(name)
    if path.is_absolute():
        return shutil.which(name)
    if path.name != name:
        return None
    for directory in safe_path_dirs(path_var):
        if found := shutil.which(str(directory / name)):
            return found
    return None


def local_path(path: Path, hops: int = 0) -> Path:
    if hops > MAX_REDIRECTS:
        raise RuntimeError("directory redirect loop")
    if str(path).replace("\\", "/").startswith("//"):
        raise HarnessError(ErrorCode.VALIDATION_ERROR, "UNC network paths are not supported")
    path = path.absolute()
    # Win32 normalizes '..' before following junctions; POSIX follows each link first.
    if os.name == "nt":
        path = Path(os.path.normpath(path))
    root = Path(path.anchor)
    for part in path.parts[1:]:
        if part == "..":
            root = root.parent
            continue
        root /= part
        if root.is_symlink() or os.path.isjunction(root):
            target = os.readlink(root)
            if os.name == "nt" and target.startswith("\\\\?\\") and target[5:7] == ":\\":
                target = target[4:]
            root = local_path(root.parent / target, hops + 1)
    return root
