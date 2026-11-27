"""`python -m app.auth "<password>"` - print an argon2id hash, for an operator.

Just the hash, for someone setting a password straight in the database.
Accounts are created with `python -m app.users create-admin <name>`.

Importing the package to get here builds ``app.auth.config``, which reads the
environment and nothing else - no database, no restore - so this helper can
run on a checkout that has never started the server.
"""

from __future__ import annotations

import sys

from .hashing import hash_password


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print('usage: python -m app.auth "<password>"', file=sys.stderr)
        return 2
    print(hash_password(argv[1]))
    return 0


if __name__ == "__main__":  # pragma: no cover - operator helper
    raise SystemExit(main(sys.argv))
