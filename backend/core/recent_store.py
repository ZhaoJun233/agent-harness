"""最近工作区列表跨重启原子持久化辅助。"""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path
from typing import cast


def load_recent_workspaces_sync(store_path: Path | None, limit: int) -> list[str]:
    if store_path is None or not store_path.is_file():
        return []
    try:
        raw: object = json.loads(store_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    seen: list[str] = []
    for item in cast(list[object], raw):
        if isinstance(item, str) and item.strip() and item not in seen:
            seen.append(item)
            if len(seen) >= limit:
                break
    return seen


def save_recent_workspaces_sync(store_path: Path | None, items: Sequence[str], limit: int) -> None:
    if store_path is None:
        return
    with suppress(OSError):
        store_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = store_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(list(items[:limit]), indent=2), encoding="utf-8")
        os.replace(tmp, store_path)


async def load_recent_workspaces(store_path: Path | None, limit: int) -> list[str]:
    return await asyncio.to_thread(load_recent_workspaces_sync, store_path, limit)


async def save_recent_workspaces(store_path: Path | None, items: Sequence[str], limit: int) -> None:
    await asyncio.to_thread(save_recent_workspaces_sync, store_path, items, limit)
