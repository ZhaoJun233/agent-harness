"""Append local ignore rules without truncating an unverified file or following links."""

import os
import stat
from collections.abc import Sequence
from pathlib import Path

from models.errors import HTTP_FORBIDDEN, ErrorCode, HarnessError

MAX_EXCLUDE_BYTES = 1024 * 1024


def append_exclude_lines(path: Path, patterns: Sequence[str]) -> None:
    parent = path.parent

    def check_dirs() -> None:
        if any(p.is_symlink() or os.path.isjunction(p) for p in (parent.parent, parent, path)):
            raise HarnessError(
                ErrorCode.FORBIDDEN, "Refusing linked Git exclusions", HTTP_FORBIDDEN
            )

    check_dirs()
    parent.mkdir(exist_ok=True)
    flags = (
        os.O_RDWR
        | os.O_APPEND
        | os.O_CREAT
        | getattr(os, "O_BINARY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    with os.fdopen(os.open(path, flags, 0o600), "r+b") as fp:
        check_dirs()
        st = os.fstat(fp.fileno())
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_nlink != 1
            or not os.path.samestat(st, path.lstat())
        ):
            raise HarnessError(
                ErrorCode.FORBIDDEN, "Refusing linked Git exclusions", HTTP_FORBIDDEN
            )
        fp.seek(0)
        raw = fp.read(MAX_EXCLUDE_BYTES + 1)
        if len(raw) > MAX_EXCLUDE_BYTES:
            raise HarnessError(
                ErrorCode.FORBIDDEN, "Git exclusions exceed size limit", HTTP_FORBIDDEN
            )
        existing = {line.strip() for line in raw.decode("utf-8", errors="replace").splitlines()}
        missing = [s for s in patterns if s not in existing]
        if missing:
            fp.write(
                (b"\n" if raw and not raw.endswith(b"\n") else b"")
                + ("\n".join(missing) + "\n").encode()
            )
