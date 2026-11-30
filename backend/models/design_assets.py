from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field


class DesignAssets(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    note: Annotated[str, Field(pattern=r"^\.harness/design-notes/dn-[0-9a-f]{12}\.md$")]
    screenshot: (
        Annotated[str, Field(pattern=r"^\.harness/design-captures/cap-[0-9a-f]{12}\.png$")] | None
    ) = None
