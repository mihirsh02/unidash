"""What every route group shares: the stores, and the paths they live at.

The module that holds a store is the module everyone else imports it from,
and that used to be main. Holding them here is what lets a route module
import the store without importing main, which is what would have made a cycle.

`app.main` re-exports `store` and `domain_store` under the same names, so
`main.store` in a test is this object and a patch on it is seen by every route.

Built at start-up, not at import. ServerStore's constructor creates the data
directory and rewrites Prometheus' file_sd document from the inventory, and
that used to happen the moment anything imported `app.main` - a test, the
auth CLI, a linter. Now `store` and `domain_store` are stand-ins (`_Deferred`)
that build the real store on first use, and `app.main.startup` calls
`build_stores()` so a real start builds them at the same moment it runs the
restores and the schema check, before the first request.

A stand-in rather than a function, because the suite holds on to these two
names: `main.store.list()`, `mock.patch.object(main.store, "purge_trash")`,
`mock.patch("app.main.store.list")`. Every attribute read, write and delete is
passed through to the real store, so a patch lands on the store itself and is
seen by every route, exactly as when this was the store.
"""

from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any, Callable, Generic, TypeVar

from .. import DATA_DIR
from ..domains import DomainStore
from ..store import ServerStore

T = TypeVar("T")

#: The API's version, in one place: the FastAPI instance reports it, and so do
#: /api/health and /api/version. It used to be read off `app.version`, which
#: the route modules cannot see without importing main.
APP_VERSION = os.getenv("UNIDASH_BUILD", "").strip() or "0.2.0"

# Paths default to the repo layout but are overridable so the service can run
# in a container with the targets directory mounted into Prometheus. DATA_FILE
# is the pre-database servers.json, imported into the `servers` table once
# (ServerStore.restore); its directory, DATA_DIR (backend/data, or
# UNIDASH_DATA_DIR), holds the mirrors.
ROOT = Path(__file__).resolve().parents[3]
DATA_FILE = Path(os.getenv("UNIDASH_DATA_FILE") or DATA_DIR / "servers.json")
DOMAINS_FILE = Path(os.getenv("UNIDASH_DOMAINS_FILE") or DATA_DIR / "domains.json")
TARGETS_FILE = Path(
    os.getenv("UNIDASH_TARGETS_FILE") or ROOT / "prometheus" / "targets" / "servers.json"
)

class _Deferred(Generic[T]):
    """A store built on first use; every attribute goes through to it.

    Its own state lives in two slots set with object.__setattr__, so the
    pass-through setattr below never sees them. `mock.patch.object` on one of
    these reads the store's attribute, sets the mock on the store, and on the
    way out deletes it from the store again - which uncovers the class's
    method, just as it would on the store itself.
    """

    __slots__ = ("_factory", "_target", "_lock")

    def __init__(self, factory: Callable[[], T]) -> None:
        object.__setattr__(self, "_factory", factory)
        object.__setattr__(self, "_target", None)
        object.__setattr__(self, "_lock", threading.Lock())

    def _deferred_build(self) -> T:
        """The real store, built now if it has not been yet. Thread-safe."""
        target = object.__getattribute__(self, "_target")
        if target is None:
            with object.__getattribute__(self, "_lock"):
                target = object.__getattribute__(self, "_target")
                if target is None:
                    target = object.__getattribute__(self, "_factory")()
                    object.__setattr__(self, "_target", target)
        return target

    @property
    def _deferred_built(self) -> bool:
        return object.__getattribute__(self, "_target") is not None

    def __getattr__(self, name: str) -> Any:
        # Only reached for names this class does not define itself.
        return getattr(self._deferred_build(), name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(self._deferred_build(), name, value)

    def __delattr__(self, name: str) -> None:
        delattr(self._deferred_build(), name)

    def __repr__(self) -> str:
        if self._deferred_built:
            return f"<deferred {object.__getattribute__(self, '_target')!r}>"
        return "<deferred store, not built yet>"


store: ServerStore = _Deferred(lambda: ServerStore(DATA_FILE, TARGETS_FILE))  # type: ignore[assignment]
# The path is the pre-database domains.json, imported once at startup (main.py
# runs that import, after the mirror - see the note there on the order).
domain_store: DomainStore = _Deferred(lambda: DomainStore(legacy_path=DOMAINS_FILE))  # type: ignore[assignment]


def build_stores() -> None:
    """Build both stores now. Called from app.main.startup, before anything
    reads them; harmless to call again."""
    store._deferred_build()  # type: ignore[attr-defined]
    domain_store._deferred_build()  # type: ignore[attr-defined]


def get_store() -> ServerStore:
    return store


def get_domains() -> DomainStore:
    return domain_store


def targets_writable() -> bool:
    """Can the file_sd document be rewritten? Every write ends in doing so."""
    return os.access(TARGETS_FILE.parent, os.W_OK)
