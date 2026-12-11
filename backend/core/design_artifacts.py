"""Publish workspace notes and screenshots through pinned artifact directories."""

import os
import re
import stat
from collections.abc import Generator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from types import MappingProxyType
from uuid import uuid4

from models.errors import HTTP_FORBIDDEN, ErrorCode, HarnessError

ARTIFACT_NAMES = MappingProxyType(
    {
        "design-notes": re.compile(r"dn-[0-9a-f]{12}\.md"),
        "design-captures": re.compile(r"cap-[0-9a-f]{12}\.png"),
    }
)
FILE_SHARE_READ_WRITE = 0x00000003
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000


def _forbidden() -> HarnessError:
    return HarnessError(
        ErrorCode.FORBIDDEN, "Refusing linked design artifact directory", HTTP_FORBIDDEN
    )


class ArtifactDirectory:
    def __init__(self, path: Path, fd: int | None) -> None:
        self._path, self._fd = path, fd

    def _entry(self, name: str) -> Path:
        return Path(name) if self._fd is not None else self._path / name

    def publish(self, name: str, data: bytes) -> None:
        if not ARTIFACT_NAMES[self._path.name].fullmatch(name):
            raise ValueError("Invalid design artifact name")
        temporary = self._entry(f".{uuid4().hex}.tmp")
        flags = os.O_WRONLY | os.O_EXCL | os.O_CREAT | getattr(os, "O_BINARY", 0)
        fd = os.open(temporary, flags, 0o600, dir_fd=self._fd)
        try:
            with os.fdopen(fd, "wb") as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            os.link(temporary, self._entry(name), src_dir_fd=self._fd, dst_dir_fd=self._fd)
        finally:
            os.unlink(temporary, dir_fd=self._fd)

    def discard(self, name: str) -> None:
        if ARTIFACT_NAMES[self._path.name].fullmatch(name):
            with suppress(FileNotFoundError):
                os.unlink(self._entry(name), dir_fd=self._fd)


@contextmanager
def _pin_windows_directory(path: Path) -> Generator[None, None, None]:
    import _winapi

    # Open the directory itself and deny rename/deletion while its children are published.
    handle = _winapi.CreateFile(
        str(path),
        0,
        FILE_SHARE_READ_WRITE,
        0,
        _winapi.OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        0,
    )
    try:
        meta = path.lstat()
        if (
            not stat.S_ISDIR(meta.st_mode)
            or meta.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise _forbidden()
        yield
    finally:
        _winapi.CloseHandle(handle)


@contextmanager
def artifact_directory(root: Path, kind: str) -> Generator[ArtifactDirectory, None, None]:
    if kind not in ARTIFACT_NAMES:
        raise ValueError("Unknown design artifact directory")
    path = root
    fd = None
    with ExitStack() as stack:
        for part in (None, ".harness", kind):
            if part is not None:
                path /= part
                with suppress(FileExistsError):
                    os.mkdir(part if fd is not None else path, 0o700, dir_fd=fd)
            if path.is_symlink() or os.path.isjunction(path):
                raise _forbidden()
            if os.name == "nt":
                stack.enter_context(_pin_windows_directory(path))
            else:
                fd = os.open(part or path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
                stack.callback(os.close, fd)
        yield ArtifactDirectory(path, fd)
