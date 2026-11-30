from pathlib import Path

import pytest
from pydantic import ValidationError

from core.workspace_queries import build_health_response, build_workspaces_snapshot
from core.workspace_registry import WorkspaceRegistry
from models.schemas import WorkspaceInfo


async def test_metadata_written_once_and_scoped_to_mount(tmp_path: Path) -> None:
    reg = WorkspaceRegistry(tmp_path, recent_store_path=tmp_path / "recent.json")
    initial = await reg.startup()
    try:
        first = initial.workspaces[0]
        health = (await build_health_response(reg)).active_workspace
        assert health is not None and health.metadata_version and first.metadata_version
        assert health.metadata_version.sequence > first.metadata_version.sequence
        snapshot = build_workspaces_snapshot(reg)
        assert snapshot.workspaces[0].metadata_version == health.metadata_version
        assert (await reg.focus_workspace(first.workspace_id)).workspaces == snapshot.workspaces
        await reg.close_workspace(first.workspace_id)
        reopened = (await reg.open_workspace(tmp_path)).workspaces[0].metadata_version
        assert reopened and reopened.instance == first.metadata_version.instance
        assert reopened.mount > first.metadata_version.mount and reopened.sequence == 1
    finally:
        await reg.shutdown()
    replacement = WorkspaceRegistry(tmp_path, recent_store_path=tmp_path / "recent.json")
    try:
        restarted = (await replacement.startup()).workspaces[0].metadata_version
        assert restarted and restarted.instance != reopened.instance
    finally:
        await replacement.shutdown()


def test_legacy_workspace_and_version_validation() -> None:
    fields = {"repo_root": "/fixture", "is_git_repo": False}
    assert WorkspaceInfo.model_validate(fields).metadata_version is None
    for bad in (0, -1, 1.5, True, "1", 2**53):
        version = {"instance": "a" * 32, "mount": 1, "sequence": bad}
        with pytest.raises(ValidationError):
            WorkspaceInfo.model_validate({**fields, "metadata_version": version})
