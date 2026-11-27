"""What a machine is for, and its own alert lines.

A row's role picks the lines its CPU, memory and disk are judged against
(thresholds.py has the lines themselves); `ThresholdOverrides` are the row's
own, metric by metric. Moved out of models.py, which re-exports every name
here.
"""

from __future__ import annotations

from enum import Enum
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator


class ServerRole(str, Enum):
    """What a machine is FOR, which decides the line its CPU, memory and disk
    are judged against - see thresholds.py for each role's lines and why.

    Set by a person, never by an announcement: a machine can say it is WSL,
    but not that it is the payroll database. A network device has no role of
    its own - its `os` already says what it is - and stays `general`.
    """

    general = "general"
    database = "database"
    file = "file"
    web = "web"


class ThresholdLevel(BaseModel):
    """One metric's pair of lines, in percent. Both or neither: a warn with
    no crit of its own would be judged against the role's crit, and a change
    of role could then put it above the line it is meant to come before."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    warn: float = Field(ge=0, le=100)
    crit: float = Field(ge=0, le=100)

    @model_validator(mode="after")
    def _ordered(self):
        if self.warn >= self.crit:
            raise ValueError("warn must be below crit")
        return self


class ThresholdOverrides(BaseModel):
    """A row's own lines for any of its metrics; the rest come from its role.

    Frozen, like the level inside it: ServerStore hands out copies of cached
    rows that share anything that is not a list, dict or set (store
    _MUTABLE_FIELDS), and a nested model that could be changed in place would
    reach back into the cache.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    cpu: Optional[ThresholdLevel] = None
    memory: Optional[ThresholdLevel] = None
    disk: Optional[ThresholdLevel] = None
