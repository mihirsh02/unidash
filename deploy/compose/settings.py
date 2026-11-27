"""The stack's settings and secrets, kept in the `settings` Docker volume.

Nothing the running stack needs lives on the host any more. It used to: a
`.env` beside docker-compose.yml, `certs/` and `prometheus/secrets/` bind
mounted from the checkout - and on 2026-09-23 the host folder they lived in
was deleted while the stack was running. Alertmanager could no longer read its
token and Cliq alerts stopped; a restart would have taken the site down. Now
every host-specific value is in a Docker volume, the configuration files are
baked into the images, and deleting any folder on the host changes nothing.

Layout of the volume, one directory per consumer, each mounted only into the
container that reads it (compose `volume.subpath`):

    api/api.env                  the API's UNIDASH_* settings, secrets included
    ops/ops.env                  database URLs for backup, drill and restore; TZ
                                 (Asia/Kolkata on a new install, OPS_DEFAULTS)
                                 and the schedule; the optional UNIDASH_BACKUP_KEY
    events/events.env            the events receiver's database URL (the app
                                 role's, kept equal to the API's) and any
                                 UNIDASH_EVENTS_* setting - its own file, so
                                 the one container that listens to the
                                 network holds no secret but that one
    postgres/superuser           the cluster superuser's name
    postgres/superuser_password
    postgres/app_password        for the unidash_app role the API connects as
    prometheus/metrics_token     presented when Prometheus scrapes the API
    alertmanager/webhook_token   presented when Alertmanager calls the API
    web/web.env                  UNIDASH_HOSTNAME, UNIDASH_ALSO_SERVE, UNIDASH_ALLOWED_NETS
    web/tls/unidash.crt|key      the certificate; absent means self-signed
    snmp/auths.yml               the SNMP credentials snmp-exporter presents to
                                 network devices, as the auth `unidash`; made
                                 as v2c community "public", replace with `put`

Run inside the stack (`docker compose run --rm settings <command>`):

    init                  create whatever is missing, with fresh secrets; never
                          replaces a value that exists. `docker compose up`
                          runs it first on its own (the settings-init service).
    show                  every file and key; secret values masked
    set FILE KEY VALUE    e.g. `set web UNIDASH_ALSO_SERVE 172.23.4.109`
    unset FILE KEY
    put PATH              a file from stdin, e.g. `put web/tls/unidash.crt < cert.pem`
                          (docker compose run -T, so stdin is passed through)
    rotate NAME           a new secret: secret-key | webhook-token | metrics-token |
                          enroll-token (the agents' shared token; creating it is
                          what turns agent announcements on) | backup-key (turns
                          on encrypted settings in backups - copy it somewhere
                          safe at once: `reveal ops UNIDASH_BACKUP_KEY`)
    reveal FILE KEY       print ONE value, unmasked, and nothing else - for piping
                          a secret into the place that needs it (an agent's
                          config), never for reading on screen
    import                {"files": {path: text}, "env": {file: {KEY: VALUE}}} on
                          stdin - for moving an existing install in

Whatever changes, `init`'s consistency pass runs afterwards: the database URLs
are rebuilt from the passwords, and the webhook token the API checks is copied
from the one Alertmanager sends, so the two can never disagree.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sys
import urllib.parse
from pathlib import Path

ROOT = Path(os.environ.get("UNIDASH_SETTINGS_ROOT", "/settings"))

#: env-file names accepted by set/unset, and where they live.
ENV_FILES = {"api": "api/api.env", "ops": "ops/ops.env", "web": "web/web.env", "events": "events/events.env"}

#: Files a container running as another user must be able to read. Everything
#: else is 0600, readable by the uid this tool runs as - the API's.
WORLD_READABLE = ("prometheus/", "alertmanager/", "postgres/", "web/", "snmp/")

SECRET_KEYS = re.compile(r"PASSWORD|SECRET|TOKEN|WEBHOOK_URL|DATABASE_URL|SUPERUSER_URL|BACKUP_KEY", re.I)
KEY_OK = re.compile(r"^[A-Z][A-Z0-9_]*$")

WEB_DEFAULTS = {
    "UNIDASH_HOSTNAME": "unidash.crimsoni.com",
    "UNIDASH_ALSO_SERVE": "",
    "UNIDASH_ALLOWED_NETS": "172.23.4.0/24 172.23.5.0/24",
}
#: Written into ops/ops.env and api/api.env when absent, so the zone the
#: schedules run in is something `settings show` states rather than an unset
#: variable a reader has to know defaults to UTC. The office's zone: the
#: backups, the digest, the monthly report's days and the clock on Cliq cards
#: all follow it. Never replaces a value that is there.
OPS_DEFAULTS = {"TZ": "Asia/Kolkata"}
API_DEFAULTS = {"TZ": "Asia/Kolkata"}
APP_USER = "unidash_app"

#: snmp/auths.yml as a new install gets it. snmp-exporter loads it after the
#: snmp.yml baked into its image, and the unidash_snmp scrape asks for the
#: auth named `unidash`, so this is the one place a community lives. Its own
#: file, not a key in an env file, because the exporter reads YAML and
#: nothing else; and in the volume, not the image, because a community is a
#: password. The same name may not also appear in snmp.yml - the exporter
#: refuses a key defined in two of its files rather than letting one win.
SNMP_AUTHS = """# SNMP credentials for network devices - see deploy/compose/settings.py.
# snmp-exporter loads this after its own snmp.yml; the unidash_snmp scrape
# presents the auth called `unidash` to every network device. Replace the
# whole file (`put snmp/auths.yml`), then `docker compose restart snmp-exporter`.
#
# SNMP v3 instead:
#
#   auths:
#     unidash:
#       version: 3
#       username: monitoring
#       security_level: authPriv      # or authNoPriv
#       password: <auth passphrase>
#       auth_protocol: SHA            # MD5, SHA, SHA224, SHA256, SHA384, SHA512
#       priv_password: <privacy passphrase>
#       priv_protocol: AES            # DES, AES, AES192, AES256 (and the C variants)
auths:
  unidash:
    version: 2
    community: public
"""


def _path(rel: str) -> Path:
    rel = rel.strip().lstrip("/")
    target = (ROOT / rel).resolve()
    if ROOT.resolve() not in target.parents and target != ROOT.resolve():
        raise SystemExit(f"settings: {rel!r} is outside the settings volume")
    return target


def _mode(rel: str) -> int:
    # A private key is never world-readable. web reads it as root at start
    # (and copies it to a 0600 file of its own), so 0600 is enough.
    if rel.endswith(".key"):
        return 0o600
    return 0o644 if rel.startswith(WORLD_READABLE) else 0o600


def write(rel: str, text: str) -> None:
    path = _path(rel)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    # The mode of where the file really lands, not of what was typed: `put
    # ./snmp/auths.yml` or `put /snmp/auths.yml` reach snmp/auths.yml
    # through _path, and as typed neither starts with "snmp/", so the file
    # came out 0600 and snmp-exporter could not read it.
    os.chmod(tmp, _mode(path.relative_to(ROOT.resolve()).as_posix()))
    os.replace(tmp, path)


def read(rel: str) -> str | None:
    try:
        return _path(rel).read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return None


def read_env(rel: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in (read(rel) or "").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key.strip()] = value
    return out


def write_env(rel: str, values: dict[str, str]) -> None:
    for key, value in values.items():
        if not KEY_OK.match(key):
            raise SystemExit(f"settings: {key!r} is not a variable name")
        if "\n" in value or "\r" in value:
            raise SystemExit(f"settings: the value for {key} contains a line break")
    header = "# Written by deploy/compose/settings.py - change with `docker compose run --rm settings set`.\n"
    write(rel, header + "".join(f"{k}={v}\n" for k, v in sorted(values.items())))


def _ensure_secret(rel: str) -> bool:
    if read(rel):
        return False
    write(rel, secrets.token_urlsafe(32) + "\n")
    return True


def _url(user: str, password: str, database: str) -> str:
    quote = urllib.parse.quote
    return f"postgresql://{quote(user, safe='')}:{quote(password, safe='')}@postgres:5432/{database}"


def init(superuser: str = "postgres") -> list[str]:
    """Create what is missing and make the derived values agree. Returns what it created."""
    made = []
    for d in ("api", "ops", "events", "postgres", "prometheus", "alertmanager", "web/tls", "snmp"):
        _path(d).mkdir(parents=True, exist_ok=True)
    # Never replaced: once someone has put their community here, init leaves it.
    if read("snmp/auths.yml") is None:
        write("snmp/auths.yml", SNMP_AUTHS)
        made.append("snmp/auths.yml")
    if not read("postgres/superuser"):
        write("postgres/superuser", superuser + "\n")
        made.append("postgres/superuser")
    for rel in ("postgres/superuser_password", "postgres/app_password",
                "prometheus/metrics_token", "alertmanager/webhook_token"):
        if _ensure_secret(rel):
            made.append(rel)

    web = read_env(ENV_FILES["web"])
    if not _path(ENV_FILES["web"]).exists():
        made.append(ENV_FILES["web"])
    for key, value in WEB_DEFAULTS.items():
        web.setdefault(key, value)
    write_env(ENV_FILES["web"], web)

    ops = read_env(ENV_FILES["ops"])
    for key, value in OPS_DEFAULTS.items():
        if key not in ops:
            ops[key] = value
            made.append(f"ops {key}={value}")
    write_env(ENV_FILES["ops"], ops)

    api = read_env(ENV_FILES["api"])
    for key, value in API_DEFAULTS.items():
        if key not in api:
            api[key] = value
            made.append(f"api {key}={value}")
    if not api.get("UNIDASH_SECRET_KEY"):
        api["UNIDASH_SECRET_KEY"] = secrets.token_urlsafe(48)
        made.append("api UNIDASH_SECRET_KEY")
    sync(api)
    return made


def sync(api: dict[str, str] | None = None) -> None:
    """The values that are derived from others, rewritten so they agree."""
    api = read_env(ENV_FILES["api"]) if api is None else api
    su_name = read("postgres/superuser") or "postgres"
    app_url = _url(APP_USER, read("postgres/app_password") or "", "unidash")
    api["UNIDASH_DATABASE_URL"] = app_url
    api["UNIDASH_WEBHOOK_TOKEN"] = read("alertmanager/webhook_token") or ""
    write_env(ENV_FILES["api"], api)

    ops = read_env(ENV_FILES["ops"])
    ops["UNIDASH_DATABASE_URL"] = app_url
    ops["UNIDASH_SUPERUSER_URL"] = _url(su_name, read("postgres/superuser_password") or "", "postgres")
    write_env(ENV_FILES["ops"], ops)

    events = read_env(ENV_FILES["events"])
    events["UNIDASH_DATABASE_URL"] = app_url
    write_env(ENV_FILES["events"], events)


def show() -> None:
    for path in sorted(p for p in ROOT.rglob("*") if p.is_file() and not p.name.endswith(".tmp")):
        rel = path.relative_to(ROOT).as_posix()
        if rel.endswith(".env"):
            print(rel)
            for key, value in sorted(read_env(rel).items()):
                shown = ("<set>" if value else "<empty>") if SECRET_KEYS.search(key) else (value or "<empty>")
                print(f"    {key}={shown}")
        elif rel == "postgres/superuser":
            print(f"{rel}: {read(rel)}")
        else:
            print(f"{rel}: <{path.stat().st_size} bytes>")


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="settings", description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_init = sub.add_parser("init")
    p_init.add_argument("--superuser", default="postgres", help="the superuser name for a NEW cluster")
    sub.add_parser("show")
    p_set = sub.add_parser("set")
    p_set.add_argument("file", choices=sorted(ENV_FILES))
    p_set.add_argument("key")
    p_set.add_argument("value")
    p_unset = sub.add_parser("unset")
    p_unset.add_argument("file", choices=sorted(ENV_FILES))
    p_unset.add_argument("key")
    p_put = sub.add_parser("put")
    p_put.add_argument("path")
    p_rot = sub.add_parser("rotate")
    p_rot.add_argument("name", choices=["secret-key", "webhook-token", "metrics-token", "enroll-token",
                                        "backup-key"])
    p_rev = sub.add_parser("reveal")
    p_rev.add_argument("file", choices=sorted(ENV_FILES))
    p_rev.add_argument("key")
    sub.add_parser("import")
    args = ap.parse_args(argv)

    if args.cmd == "init":
        made = init(args.superuser)
        print("settings: created " + (", ".join(made) if made else "nothing - everything was already there"))
    elif args.cmd == "show":
        show()
    elif args.cmd in ("set", "unset"):
        rel = ENV_FILES[args.file]
        values = read_env(rel)
        if args.cmd == "set":
            values[args.key] = args.value
        else:
            values.pop(args.key, None)
        write_env(rel, values)
        sync()
        print(f"settings: {args.cmd} {args.key} in {rel}; restart the services that read it")
    elif args.cmd == "put":
        write(args.path, sys.stdin.read())
        sync()
        print(f"settings: wrote {args.path}")
    elif args.cmd == "rotate":
        if args.name == "backup-key":
            ops = read_env(ENV_FILES["ops"])
            had = bool(ops.get("UNIDASH_BACKUP_KEY"))
            ops["UNIDASH_BACKUP_KEY"] = secrets.token_urlsafe(32)
            write_env(ENV_FILES["ops"], ops)
            sync()
            # The key lives in this volume, and the volume is what it protects
            # in a backup - so the copy that matters is the one kept elsewhere.
            print("settings: new backup key in ops/ops.env. Copy it now to a password manager "
                  "(not onto this host, not beside the backups): "
                  "docker compose run --rm settings reveal ops UNIDASH_BACKUP_KEY")
            if had:
                print("settings: runs taken with the previous key still need the previous key")
            print("settings: then docker compose restart scheduler")
            return 0
        if args.name in ("secret-key", "enroll-token"):
            key = "UNIDASH_SECRET_KEY" if args.name == "secret-key" else "UNIDASH_ENROLL_TOKEN"
            api = read_env(ENV_FILES["api"])
            api[key] = secrets.token_urlsafe(48 if args.name == "secret-key" else 32)
            write_env(ENV_FILES["api"], api)
        else:
            rel = "alertmanager/webhook_token" if args.name == "webhook-token" else "prometheus/metrics_token"
            write(rel, secrets.token_urlsafe(32) + "\n")
        sync()
        print(f"settings: rotated {args.name}; restart the stack's services to pick it up")
    elif args.cmd == "reveal":
        value = read_env(ENV_FILES[args.file]).get(args.key)
        if value is None:
            raise SystemExit(f"settings: {args.key} is not set in {ENV_FILES[args.file]}")
        sys.stdout.write(value)
    elif args.cmd == "import":
        data = json.loads(sys.stdin.read() or "{}")
        for rel, text in (data.get("files") or {}).items():
            write(rel, text if text.endswith("\n") else text + "\n")
        for name, values in (data.get("env") or {}).items():
            rel = ENV_FILES[name]
            merged = read_env(rel)
            merged.update({k: str(v) for k, v in values.items()})
            write_env(rel, merged)
        made = init()
        print("settings: imported; then created " + (", ".join(made) if made else "nothing more"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
