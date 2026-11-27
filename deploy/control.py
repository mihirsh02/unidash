"""Restart the stack's services and clean up old images, when the admin panel asks.

The compose stack's `control` service: the one container that holds the Docker
socket. It exists so the Super Admin can restart a service or reclaim the disk
old releases take up from the admin panel, without anyone shelling into the
host - and so that nothing else in the stack ever needs the socket.

    python deploy/control.py            # the loop (the service's command)
    python deploy/control.py --show     # what it would clean, and exit

**It listens on nothing.** No port, no token: it reads the admin panel's
requests from Postgres (ops_requests, the table the scheduler answers backups
from), claims the kinds that are its own, does them and writes the outcome back
into the same row. The API writes those rows only for a Super Admin
(backend/app/api/admin_panel.py), and records each in the audit log.

**What it can do, and nothing else** - the socket itself is all-powerful, so the
limits are here, in code, checked on every request:

* restart one of the stack's services, by its compose name, from SERVICES.
  Only containers labelled with this container's own compose project, so the
  production stack's control cannot touch the QA stack or any other project on
  the host. Never itself.
* delete old UniDash images: tags of this project's images (by the same label)
  that no container uses, older than the newest KEEP_RELEASES releases of each
  service - those stay, for tools/release.py --rollback. Never forced: Docker
  refuses to delete an image a container still uses, and so does this.
* clear Docker's build cache that no build is using - all of it, however
  recent: UniDash rebuilds rarely, and the disk matters more than the next
  build's few minutes. The one thing that reaches beyond the project: the cache
  is the host's. It only costs the next build some time.

No run, exec, create, pull, volume or network call exists in this file.

**What it publishes**: every HEARTBEAT_SECONDS, app_state "control" - that it
is alive, and what the images and the build cache take - which the panel shows
and uses to decide whether to offer the buttons at all.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import signal
import socket
import sys
import threading
import time
import urllib.parse
from datetime import datetime
from pathlib import Path
from typing import Callable, Optional

HERE = Path(__file__).resolve().parent

#: The stack's long-running services, by compose name: what may be restarted.
#: backend/app/api/admin_panel.py SERVICES lists the same eight.
SERVICES = ("web", "api", "postgres", "prometheus", "alertmanager", "snmp-exporter", "events", "scheduler")

#: The kinds of ops_requests row that are this service's; the scheduler takes
#: the others.
KINDS = ("restart", "prune_images", "prune_build_cache")

#: Releases of each image kept by the clean-up, newest first: what
#: tools/release.py --rollback can go back to without building.
KEEP_RELEASES = 3

#: A release tag (tools/release.py): 2026.09.27-de28859, maybe -dirty.
RELEASE_TAG = re.compile(r"^\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7,}(-dirty)?$")

POLL_SECONDS = 5
HEARTBEAT_SECONDS = 30
#: /images/json and the build cache are measured this often, and after every
#: request: sizes do not change between releases.
INVENTORY_SECONDS = 300
#: How long a restarted service has to report healthy before the answer says
#: it did not.
HEALTHY_WITHIN_SECONDS = 120
#: The file the container's healthcheck reads: touched every poll.
BEAT_FILE = Path(os.getenv("UNIDASH_CONTROL_BEAT_FILE") or "/tmp/control-beat")  # noqa: S108 - its own tmpfs
SOCKET = os.getenv("UNIDASH_DOCKER_SOCKET") or "/var/run/docker.sock"

stop = threading.Event()


def emit(**fields) -> None:
    """One JSON line on stdout: the container log is the record."""
    fields.setdefault("at", datetime.now().astimezone().isoformat(timespec="seconds"))
    print(json.dumps(fields, default=str), flush=True)


# ---------------------------------------------------------------------------
# Docker, over its socket, with the standard library
# ---------------------------------------------------------------------------
class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("docker", timeout=timeout)
        self._path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._path)


class DockerError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(f"Docker answered {status}: {message}")
        self.status = status


class Docker:
    """The handful of Engine API calls this service makes, and no others."""

    def __init__(self, path: str = SOCKET, timeout: float = 180.0):
        self.path = path
        self.timeout = timeout

    def _call(self, method: str, url: str, query: Optional[dict] = None):
        if query:
            url += "?" + urllib.parse.urlencode(query)
        conn = _UnixConnection(self.path, self.timeout)
        try:
            conn.request(method, url)
            resp = conn.getresponse()
            body = resp.read()
        finally:
            conn.close()
        if resp.status >= 400:
            try:
                message = json.loads(body).get("message", "")
            except ValueError:
                message = body.decode("utf-8", "replace")[:200]
            raise DockerError(resp.status, message)
        return json.loads(body) if body.strip() else None

    def container(self, ident: str) -> dict:
        return self._call("GET", f"/containers/{urllib.parse.quote(ident)}/json")

    def containers(self, labels: tuple[str, ...] = ()) -> list[dict]:
        query = {"all": "1"}
        if labels:
            query["filters"] = json.dumps({"label": list(labels)})
        return self._call("GET", "/containers/json", query) or []

    def restart(self, ident: str, grace: int = 30) -> None:
        self._call("POST", f"/containers/{urllib.parse.quote(ident)}/restart", {"t": str(grace)})

    def images(self, labels: tuple[str, ...] = ()) -> list[dict]:
        query = {}
        if labels:
            query["filters"] = json.dumps({"label": list(labels)})
        return self._call("GET", "/images/json", query) or []

    def untag(self, tag: str) -> list[dict]:
        # Never force: a tag a container still uses stays, and Docker says so.
        return self._call("DELETE", f"/images/{urllib.parse.quote(tag, safe='')}", {"noprune": "0"}) or []

    def build_cache(self) -> list[dict]:
        return (self._call("GET", "/system/df", {"type": "build-cache"}) or {}).get("BuildCache") or []

    def prune_build_cache(self) -> dict:
        # all=1: not only dangling layers - everything no running build holds.
        return self._call("POST", "/build/prune", {"all": "1"}) or {}


# ---------------------------------------------------------------------------
# What may be touched
# ---------------------------------------------------------------------------
def own_project(docker: Docker) -> str:
    """This container's compose project, from its own labels. None: refuse to start."""
    me = docker.container(socket.gethostname())
    project = ((me.get("Config") or {}).get("Labels") or {}).get("com.docker.compose.project")
    if not project:
        raise RuntimeError("this container has no compose project label - start it with docker compose")
    return project


def service_containers(docker: Docker, project: str, service: str) -> list[dict]:
    if service not in SERVICES:
        raise ValueError(f"{service!r} is not one of the stack's services")
    return docker.containers((f"com.docker.compose.project={project}", f"com.docker.compose.service={service}"))


def restart_service(docker: Docker, project: str, service: str,
                    clock: Callable[[], float] = time.monotonic,
                    sleep: Callable[[float], None] = time.sleep) -> str:
    """Restart every container of `service`, then wait for it to be healthy. Returns the answer."""
    found = service_containers(docker, project, service)
    if not found:
        raise ValueError(f"no {service} container in {project}")
    started = clock()
    for c in found:
        docker.restart(c["Id"])
    # Healthy, or at least running when the service has no healthcheck.
    while True:
        states = []
        for c in found:
            state = (docker.container(c["Id"]).get("State") or {})
            health = (state.get("Health") or {}).get("Status")
            states.append(health or ("healthy" if state.get("Running") else state.get("Status", "unknown")))
        took = int(clock() - started)
        if all(s == "healthy" for s in states):
            return f"restarted, healthy after {took} s"
        if took >= HEALTHY_WITHIN_SECONDS:
            return f"restarted, but {', '.join(sorted(set(states)))} after {took} s"
        sleep(2)


def image_plan(docker: Docker, project: str) -> dict:
    """What the clean-up would delete and keep: this project's images only."""
    images = docker.images((f"com.docker.compose.project={project}",))
    used = {c.get("ImageID") for c in docker.containers()}
    by_repo: dict[str, list[tuple[float, str, dict]]] = {}
    for image in images:
        for tag in image.get("RepoTags") or []:
            repo = tag.rpartition(":")[0]
            if repo.startswith("unidash-"):
                by_repo.setdefault(repo, []).append((float(image.get("Created") or 0), tag, image))
    delete, keep = [], []
    for tags in by_repo.values():
        releases = sorted((t for t in tags if RELEASE_TAG.match(t[1].rpartition(":")[2])), key=lambda t: -t[0])
        newest = {t[1] for t in releases[:KEEP_RELEASES]}
        for _created, tag, image in tags:
            # In use, a recent release, or a tag somebody made by hand (qa,
            # latest): kept.
            kept = image.get("Id") in used or tag in newest or not RELEASE_TAG.match(tag.rpartition(":")[2])
            (keep if kept else delete).append(tag)
    # An image is freed only when every one of its tags goes.
    gone = [i for i in images if i.get("RepoTags") and all(t in delete for t in i["RepoTags"])]
    return {"delete": sorted(delete), "keep": sorted(keep),
            "reclaimable_bytes": sum(int(i.get("Size") or 0) for i in gone),
            "bytes": sum(int(i.get("Size") or 0) for i in images), "count": len(images)}


def prune_images(docker: Docker, project: str) -> str:
    plan = image_plan(docker, project)
    gone, refused = 0, []
    for tag in plan["delete"]:
        try:
            docker.untag(tag)
            gone += 1
        except DockerError as err:
            refused.append(f"{tag} ({err.status})")
    answer = f"deleted {gone} old image {'tag' if gone == 1 else 'tags'}, about {_mb(plan['reclaimable_bytes'])}"
    if refused:
        answer += f"; Docker kept {len(refused)}: {', '.join(refused[:3])}"
    return answer


def build_cache_size(docker: Docker) -> dict:
    records = docker.build_cache()
    total = sum(int(r.get("Size") or 0) for r in records)
    idle = sum(int(r.get("Size") or 0) for r in records if not r.get("InUse") and not r.get("Shared"))
    return {"bytes": total, "unused_bytes": idle}


def prune_build_cache(docker: Docker) -> str:
    out = docker.prune_build_cache()
    return f"cleared {_mb(int(out.get('SpaceReclaimed') or 0))} of build cache"


def _mb(n: int) -> str:
    return f"{n / 1e9:.1f} GB" if n >= 1e9 else f"{round(n / 1e6)} MB"


# ---------------------------------------------------------------------------
# Requests, and what is published
# ---------------------------------------------------------------------------
_QUEUE = None


def _requests():
    """This service's side of ops_requests (deploy/ops_requests.py, shared with
    the scheduler): one connection, kept, and the rows a restart left
    half-done - a restart of this very service, say - closed before the first
    claim."""
    global _QUEUE
    if _QUEUE is None:
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        import ops_requests

        if not ops_requests.database_url():
            raise SystemExit("control: no UNIDASH_DATABASE_URL - it reads the admin panel's requests from Postgres")
        _QUEUE = ops_requests.Requests(KINDS, "control", emit=emit, stop=stop)
    return _QUEUE


def serve_request(docker: Docker, project: str) -> bool:
    """Claim and do one pending request of this service's kinds. True if there was one."""
    queue = _requests()
    row = queue.claim()
    if row is None:
        return False
    req_id, kind, target, who = row
    emit(event="request", id=req_id, kind=kind, target=target, by=who)
    try:
        if kind == "restart":
            ok, result = True, restart_service(docker, project, target or "")
        elif kind == "prune_images":
            ok, result = True, prune_images(docker, project)
        elif kind == "prune_build_cache":
            ok, result = True, prune_build_cache(docker)
        else:
            ok, result = False, f"unknown request {kind!r}"
    except ValueError as err:
        ok, result = False, str(err)
    except Exception as err:  # the loop must survive any one request
        ok, result = False, f"failed: {err}"
    # A restart of postgres drops the connection the request came on: the
    # answer is retried on a fresh one, for as long as the database takes to
    # be back (ops_requests.FINISH_WITHIN_SECONDS, HEALTHY_WITHIN_SECONDS).
    queue.finish(req_id, ok, result)
    emit(event="request-done", id=req_id, kind=kind, ok=ok, result=result)
    return True


def inventory(docker: Docker, project: str) -> dict:
    out: dict = {"project": project}
    try:
        plan = image_plan(docker, project)
        out["images"] = {k: plan[k] for k in ("count", "bytes", "reclaimable_bytes")} | {"delete": len(plan["delete"])}
    except Exception as err:
        out["images_error"] = str(err)
    try:
        out["build_cache"] = build_cache_size(docker)
    except Exception as err:
        out["build_cache_error"] = str(err)
    return out


def publish(state: dict) -> None:
    # On the requests' connection: one per service, not one per heartbeat.
    _requests().execute(
        "INSERT INTO app_state (key, value, updated_at) VALUES ('control', %s::jsonb, now()) "
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        (json.dumps(state),),
    )


def loop(docker: Docker) -> int:
    emit(event="started", services=list(SERVICES))
    project: Optional[str] = None
    measured, beat, state = 0.0, 0.0, {}
    while not stop.is_set():
        BEAT_FILE.touch()
        did = False
        now = time.monotonic()
        if project is None:
            # A socket that is not there (Docker-in-Docker in CI, a host that
            # mounts none) is said, not crashed on: the panel shows why its
            # buttons are off, and requests wait until it is back.
            try:
                project = own_project(docker)
                emit(event="docker", project=project)
                measured = 0.0
            except Exception as err:
                state = {"error": f"cannot reach Docker: {err}"}
        if project is not None:
            try:
                did = serve_request(docker, project)
            except Exception as err:
                emit(event="request-poll-failed", error=str(err))
            if did or now - measured >= INVENTORY_SECONDS:
                state = inventory(docker, project)
                measured = now
        if did or now - beat >= HEARTBEAT_SECONDS:
            try:
                publish(state | {"at": time.time(), "keep_releases": KEEP_RELEASES})
                beat = now
            except Exception as err:
                emit(event="publish-failed", error=str(err))
        if not did:
            stop.wait(POLL_SECONDS)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--show", action="store_true", help="print what the clean-up would do, and exit")
    args = parser.parse_args()
    docker = Docker()
    if args.show:
        project = own_project(docker)
        print(json.dumps({"images": image_plan(docker, project), "build_cache": build_cache_size(docker)}, indent=2))
        return 0

    def on_signal(signum, _frame):
        emit(event="stopping", signal=signal.Signals(signum).name)
        stop.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    return loop(docker)


if __name__ == "__main__":
    sys.exit(main())
