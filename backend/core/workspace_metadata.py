from itertools import count
from uuid import uuid4

from models.schemas import GitMetadataVersion


class WorkspaceMountClock:
    def __init__(self) -> None:
        self._instance = uuid4().hex
        self._mounts = count(1)

    def next_mount(self) -> GitMetadataVersion:
        return GitMetadataVersion(instance=self._instance, mount=next(self._mounts), sequence=1)
