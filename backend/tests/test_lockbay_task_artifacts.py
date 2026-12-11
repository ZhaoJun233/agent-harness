import asyncio
import os
from pathlib import Path

import pytest
from tests.lockbay_servers import workspace_lane
from tests.worktree_fixtures import init_repo, link_dir

from db.blackboard import BlackboardDB
from models.requests import TaskPatch
from models.schemas import TaskStatus


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_task_artifacts_belong_to_their_board(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / "state") as (c, _):
        task = (await c.post("tasks", json={"title": "task", "prompt": "fixture"})).json()[
            "task_id"
        ]
        async with BlackboardDB(repo / ".harness/blackboard.db") as board:
            await board.update_task(
                task, TaskPatch(status=TaskStatus.COMPLETED, snapshot_commit="HEAD")
            )
        denied = await c.post("tasks", json={"title": "child", "prompt": "p", "depends_on": [task]})
        assert denied.status_code == 409 and denied.json()["code"] == "CONFLICT"
        orphan = repo / ".lockbay/logs" / f"{task}.log"
        orphan.parent.mkdir(parents=True)
        orphan.write_bytes(b"different board")
        url = f"tasks/{task}/log"
        assert (await c.get(url)).json()["log"] == ""
        logs = repo / ".harness/logs"
        logs.mkdir(exist_ok=True)
        external = tmp_path / "outside"
        external.write_bytes(b"private fixture")
        path = logs / f"{task}.log"
        await asyncio.to_thread(os.link, external, path)
        hardlink = await c.get(url)
        assert hardlink.status_code == 403 and "private fixture" not in hardlink.text
        path.unlink()
        logs.rmdir()
        await link_dir(logs, tmp_path)
        redirect = await c.get(url)
        assert redirect.status_code == 403 and redirect.json()["code"] == "FORBIDDEN"
        if os.name == "nt":
            logs.rmdir()
        else:
            logs.unlink()
        assert (await c.delete(f"tasks/{task}")).status_code == 200
        assert (
            orphan.read_bytes() == b"different board"
            and external.read_bytes() == b"private fixture"
        )
