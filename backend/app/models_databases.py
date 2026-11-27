"""The databases a machine runs, as the inventory lists them.

`DatabaseEntry` is one entry of Server.databases: which engine, the
exporter's port, and a name a person chose. Moved out of models.py, which
re-exports every name here.
"""

from __future__ import annotations

import re
from enum import Enum
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .text import clean_text


class DatabaseEngine(str, Enum):
    """A database a machine runs, watched from inside by its own exporter.

    Without this a database is visible only as the machine it runs on, and a
    database can be locked up, replicating hours behind or refusing
    connections while its host's CPU and memory look perfectly healthy.

    postgres  prometheus-community/postgres_exporter, beside the database
    mysql     prom/mysqld-exporter, the same way (MariaDB too)
    mssql     windows_exporter's own `mssql` collector: SQL Server's
              counters arrive in the Windows scrape the machine already has,
              so there is no second exporter, no second target and no port
    """

    postgres = "postgres"
    mysql = "mysql"
    mssql = "mssql"


#: The port an entry is filled in with when none is given. The agent serves
#: every database on the machine's own port (store_targets.py), so this is
#: kept only so rows written by older releases keep validating; nothing
#: reads it. SQL Server is absent on purpose (see DatabaseEngine).
DATABASE_PORTS: dict[DatabaseEngine, int] = {
    DatabaseEngine.postgres: 9187,
    DatabaseEngine.mysql: 9104,
}

#: How many databases one machine may list. One exporter answers for every
#: database on its server - a Postgres cluster with forty databases is one
#: entry - so an entry is a database SERVER, and four is already a crowded
#: host (a Postgres and a MySQL side by side, each with a second instance).
MAX_DATABASES = 4

_DB_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$")


class DatabaseEntry(BaseModel):
    """One database server on a machine, as the inventory lists it.

    `name` is a label a person chose ("orders") - it becomes the `db_name`
    label on the exporter's series and the heading on the server page. It is
    not the name of a database inside the server: the exporter reports those
    itself, as `datname`.

    Frozen, so a copy of a row (store._copy) that shares these with the
    cached one cannot reach back into the cache through them.
    """

    model_config = ConfigDict(frozen=True)

    engine: DatabaseEngine
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    name: Optional[str] = Field(default=None, max_length=32)

    @field_validator("name")
    @classmethod
    def _clean_db_name(cls, v: Optional[str]) -> Optional[str]:
        """Letters, digits, space, `_ . -`, 32 at most; blank reads as None.

        Narrower than a server name: it is written into a Prometheus label
        and read back into PromQL selectors, and nothing a person would call
        a database needs a quote or a brace.
        """
        v = (v or "").strip()
        if not v:
            return None
        clean_text(v, field="name")
        if not _DB_NAME_RE.match(v):
            raise ValueError("a database name may use letters, digits, spaces and _ . - (32 at most)")
        return v

    @model_validator(mode="before")
    @classmethod
    def _default_port(cls, data):
        """The engine's exporter port when none is given - before validation,
        because the model is frozen by the time an after-validator runs."""
        if isinstance(data, dict) and data.get("port") is None:
            try:
                engine = DatabaseEngine(data.get("engine"))
            except ValueError:
                return data  # the field's own validation says what is wrong
            if engine in DATABASE_PORTS:
                data = {**data, "port": DATABASE_PORTS[engine]}
        return data

    @model_validator(mode="after")
    def _no_port_for_mssql(self):
        if self.engine == DatabaseEngine.mssql and self.port is not None:
            raise ValueError("SQL Server is read from the machine's own metrics page and takes no port of its own")
        return self

    @property
    def scraped(self) -> bool:
        """Whether this entry is a target of its own (postgres, mysql) or rides
        on the machine's Windows scrape (mssql)."""
        return self.engine != DatabaseEngine.mssql


def _check_databases(entries: list[DatabaseEntry]) -> list[DatabaseEntry]:
    """Refuse the same exporter listed twice.

    Two entries on one port are one scrape target; in the file_sd document
    they would be two target groups for the same address, and every series
    would be stored twice under two names. SQL Server has no port, and one
    collector reports every instance on the machine, so it may appear once.
    """
    seen: set[tuple] = set()
    for db in entries:
        key = (db.engine, db.port) if db.scraped else (db.engine,)
        if key in seen:
            raise ValueError(
                "SQL Server is listed twice; one entry covers every instance on the machine"
                if not db.scraped
                else f"{db.engine.value} on port {db.port} is listed twice; one exporter answers "
                "for every database on that server"
            )
        seen.add(key)
    return entries
