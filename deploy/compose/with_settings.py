"""Start a program with the stack's settings loaded from the settings volume.

The API image's entrypoint. UNIDASH_SETTINGS names one or more env files,
comma-separated (in compose: /run/unidash/api/api.env, or /run/unidash/ops/ops.env
for the backup jobs); each KEY=VALUE line is put into the environment, then the command runs
in this process's place.

A value set by compose itself wins over the file. What compose sets is
structural - where Prometheus is, which file the metrics token is in - and a
settings file must not be able to move it.

Files are read literally: no quoting, no expansion, everything after the first
`=` is the value. A webhook URL is full of `&` and `?`; sourcing it as shell
would run half of it as a command. With UNIDASH_SETTINGS unset this simply
runs the command, so the image still works on its own.
"""

from __future__ import annotations

import os
import sys


def load(paths: str) -> None:
    for path in (p.strip() for p in paths.split(",")):
        if not path:
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                lines = fh.read().splitlines()
        except FileNotFoundError:
            # Missing settings are loud: the service would otherwise start
            # without its secrets and fail somewhere less obvious.
            print(f"with_settings: {path} does not exist - run `docker compose run --rm settings init`",
                  file=sys.stderr)
            raise SystemExit(78) from None
        for line in lines:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value)


def main() -> None:
    if len(sys.argv) < 2:
        print("usage: with_settings.py COMMAND [ARGS...]", file=sys.stderr)
        raise SystemExit(64)
    load(os.environ.get("UNIDASH_SETTINGS", ""))
    os.execvp(sys.argv[1], sys.argv[1:])  # noqa: S606 - replacing this process is the point


if __name__ == "__main__":
    main()
