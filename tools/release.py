"""Name a build: the image tag and the git revision the stack is built as - and go back to one.

    python tools/release.py                 # print UNIDASH_VERSION=... and UNIDASH_REVISION=...
    python tools/release.py --write-env     # ...and set both in .env beside docker-compose.yml
    docker compose build && docker compose up -d

    python tools/release.py --list          # the builds on this host, and which one .env names
    python tools/release.py --rollback 2026.09.24-708856b          # point .env at it, print the command
    python tools/release.py --rollback 2026.09.24-708856b --apply  # ...and run it

The version is `<UTC date>-<short sha>`, e.g. 2026.09.24-708856b: it sorts
by date, says which commit it is, and is a valid Docker tag. A checkout with
uncommitted changes gets `-dirty`, so an image built from a working copy can
never pass for the commit it started from. The full sha goes in
UNIDASH_REVISION, which becomes the images' org.opencontainers.image.revision
label; the version is what the API reports at /api/version.

**Rolling back is building nothing.** Every release leaves its five images
(IMAGES below) on the host under its tag, so going back is pointing .env at
an older tag and recreating the containers. --rollback does it without a
hand edit: it checks that all five images exist at that tag - a tag with one
missing would have compose BUILD that one from whatever the checkout holds
now, which is not a rollback - takes UNIDASH_REVISION from the images' own
revision label, writes both into .env, and prints the one command left, or
runs it with --apply. A tag missing any image is refused, and .env is left
as it was. OPERATIONS.md, "Upgrading and rolling back", has the procedure,
including the one thing this cannot undo: a schema the newer API migrated.

Why a script and not a line in the docs: the same two values have to be
computed the same way on this laptop today and on a Linux server tomorrow,
from Git Bash, PowerShell or sh alike. Standard library, git and the docker
CLI only.
"""

from __future__ import annotations

import argparse
import re
import shlex
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KEYS = ("UNIDASH_VERSION", "UNIDASH_REVISION")

#: Every image docker-compose.yml builds, all tagged ${UNIDASH_VERSION}.
IMAGES = ("unidash-api", "unidash-web", "unidash-prometheus", "unidash-alertmanager", "unidash-postgres",
          "unidash-snmp-exporter")
REVISION_LABEL = "org.opencontainers.image.revision"

#: What recreates the stack on the tag .env now names. --no-build: every image
#: is already there (--rollback checked), and a rollback must never build.
UP = ("docker", "compose", "up", "-d", "--no-build", "--wait")

#: A tag is what Docker accepts as one; anything else is refused before it
#: reaches a command line or .env.
TAG = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")


def git(*args: str) -> str:
    exe = shutil.which("git")
    if not exe:
        raise SystemExit("git is not on PATH - release.py names a build after its commit")
    # A resolved executable and fixed arguments; no shell.
    done = subprocess.run([exe, *args], cwd=ROOT, capture_output=True, text=True, check=False)  # noqa: S603
    if done.returncode != 0:
        raise SystemExit(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout.strip()


def docker(*args: str) -> subprocess.CompletedProcess:
    exe = shutil.which("docker")
    if not exe:
        raise SystemExit("docker is not on PATH - the images live in the Docker engine")
    # A resolved executable and our own arguments; no shell.
    return subprocess.run([exe, *args], cwd=ROOT, capture_output=True, text=True, check=False)  # noqa: S603


def build_identity(now: datetime | None = None) -> dict[str, str]:
    revision = git("rev-parse", "HEAD")
    dirty = bool(git("status", "--porcelain", "--untracked-files=no"))
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y.%m.%d")
    version = f"{stamp}-{revision[:7]}" + ("-dirty" if dirty else "")
    return {"UNIDASH_VERSION": version, "UNIDASH_REVISION": revision + ("-dirty" if dirty else "")}


def write_env(path: Path, values: dict[str, str]) -> None:
    """Set the keys in an env file, keeping every other line as it was.

    A commented-out `# UNIDASH_VERSION=...` (as in .env.compose.example) is
    replaced in place rather than left beside a second, live line.
    """
    lines = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
    pending = dict(values)
    out = []
    for line in lines:
        match = re.match(r"^\s*#?\s*([A-Z_][A-Z0-9_]*)=", line)
        if match and match.group(1) in pending:
            key = match.group(1)
            out.append(f"{key}={pending.pop(key)}")
        else:
            out.append(line)
    out += [f"{key}={value}" for key, value in pending.items()]
    path.write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")


def env_version(path: Path) -> str | None:
    """The UNIDASH_VERSION a live line of the env file sets, if any."""
    if not path.is_file():
        return None
    for line in path.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.strip().partition("=")
        if sep and key == "UNIDASH_VERSION":
            return value.strip() or None
    return None


def image_revision(image: str, tag: str) -> str | None:
    """The revision label of image:tag - "" when it has none - or None when
    there is no such image on this host."""
    done = docker("image", "inspect", "--format",
                  f'{{{{ index .Config.Labels "{REVISION_LABEL}" }}}}', f"{image}:{tag}")
    if done.returncode != 0:
        return None
    value = done.stdout.strip()
    return "" if value in ("", "<no value>") else value


def host_builds() -> dict[str, dict[str, str]]:
    """tag -> {image: revision label} for every tag of the five images here.

    Two docker calls whatever the number of tags: one listing, and one
    inspect of every image found, by id.
    """
    listing = docker("image", "ls", "--format", "{{.Repository}}\t{{.Tag}}\t{{.ID}}")
    if listing.returncode != 0:
        raise SystemExit(f"docker image ls failed: {listing.stderr.strip()}")
    found: list[tuple[str, str, str]] = []
    for line in listing.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) == 3 and parts[0] in IMAGES and parts[1] != "<none>":
            found.append((parts[0], parts[1], parts[2].removeprefix("sha256:")))
    revisions: dict[str, str] = {}
    ids = sorted({image_id for _, _, image_id in found})
    if ids:
        inspected = docker("image", "inspect", "--format",
                           f'{{{{ .Id }}}}\t{{{{ index .Config.Labels "{REVISION_LABEL}" }}}}', *ids)
        for line in inspected.stdout.splitlines():
            full, _, revision = line.partition("\t")
            revision = revision.strip()
            revisions[full.strip().removeprefix("sha256:")] = "" if revision == "<no value>" else revision
    builds: dict[str, dict[str, str]] = {}
    for image, tag, image_id in found:
        revision = next((rev for full, rev in revisions.items() if full.startswith(image_id)), "")
        builds.setdefault(tag, {})[image] = revision
    return builds


def list_builds(env_path: Path) -> int:
    current = env_version(env_path)
    builds = host_builds()
    if not builds:
        print("no unidash-* images on this host")
        return 1
    width = max(len(tag) for tag in builds)
    for tag in sorted(builds, reverse=True):
        images = builds[tag]
        revision = images.get("unidash-api") or next((rev for rev in images.values() if rev), "")
        missing = [image.removeprefix("unidash-") for image in IMAGES if image not in images]
        state = "complete" if not missing else f"INCOMPLETE, no {', '.join(missing)}"
        marker = f"   <- {env_path.name}" if tag == current else ""
        print(f"{tag:<{width}}  {(revision or 'unknown')[:12]:<12}  {state}{marker}")
    if current and current not in builds:
        print(f"\n{env_path.name} names {current}, which is not on this host")
    return 0


def rollback(tag: str, env_path: Path, apply: bool) -> int:
    if not TAG.match(tag):
        print(f"refusing: {tag!r} is not an image tag", file=sys.stderr)
        return 2
    revisions = {image: image_revision(image, tag) for image in IMAGES}
    missing = [f"{image}:{tag}" for image, revision in revisions.items() if revision is None]
    if missing:
        print(f"refusing: {', '.join(missing)} {'is' if len(missing) == 1 else 'are'} not on this "
              "host. Every image must be there, or compose would build the missing one from the "
              "checkout. `python tools/release.py --list` shows the complete builds.", file=sys.stderr)
        return 2
    labelled = {revision for revision in revisions.values() if revision}
    if len(labelled) > 1:
        print(f"warning: the images at {tag} carry different revisions "
              f"({', '.join(sorted(labelled))}); using unidash-api's", file=sys.stderr)
    revision = revisions["unidash-api"] or next(iter(labelled), "") or "unknown"

    before = env_version(env_path)
    write_env(env_path, {"UNIDASH_VERSION": tag, "UNIDASH_REVISION": revision})
    print(f"{env_path}: UNIDASH_VERSION {before or '(unset)'} -> {tag}, UNIDASH_REVISION={revision}")
    command = list(UP)
    if env_path.resolve() != (ROOT / ".env").resolve():
        command[2:2] = ["--env-file", str(env_path)]
    print("If the release you are leaving changed the database schema, restore the backup taken "
          'before it first (OPERATIONS.md, "Upgrading and rolling back").')
    if not apply:
        print("\nnow run, from the repository root:\n\n    " + shlex.join(command))
        return 0
    print("\nrunning: " + shlex.join(command), flush=True)
    done = docker(*command[1:])
    sys.stdout.write(done.stdout)
    sys.stderr.write(done.stderr)
    return done.returncode


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--write-env", nargs="?", const=str(ROOT / ".env"), metavar="FILE",
                        help="also set both values in FILE (default: .env in the repository root)")
    parser.add_argument("--list", action="store_true",
                        help="list the unidash-* builds on this host and which one .env names")
    parser.add_argument("--rollback", metavar="TAG",
                        help="point .env at the build TAG (all five images must exist)")
    parser.add_argument("--apply", action="store_true",
                        help="with --rollback: also run `docker compose up -d --no-build --wait`")
    parser.add_argument("--env", default=str(ROOT / ".env"), metavar="FILE",
                        help="the env file --list reads and --rollback writes (default: .env)")
    args = parser.parse_args(argv)

    if args.apply and not args.rollback:
        parser.error("--apply goes with --rollback")
    if args.list:
        return list_builds(Path(args.env))
    if args.rollback:
        return rollback(args.rollback, Path(args.env), args.apply)

    values = build_identity()
    for key in KEYS:
        print(f"{key}={values[key]}")
    if args.write_env:
        write_env(Path(args.write_env), values)
        print(f"written to {args.write_env}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
