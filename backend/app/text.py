"""One rule for text a person typed, applied everywhere such text is accepted.

Every model had its own stripping validator and they all stopped at the same
place: whitespace. None of them looked at control characters, and one of those
is not cosmetic.

**PostgreSQL text cannot contain a NUL byte.** Not "should not" - the driver
refuses it, raising `psycopg.DataError` from inside the query. That happens
below every route, outside any handler, so it surfaces as a 500. Any
authenticated caller could therefore crash the domains or users endpoint with
a two-character name, and the fuzz sweep in tests/test_validation.py duly did.

The other control characters are not a crash, but there is no legitimate
username containing a bell or a backspace, and a name that contains a newline
breaks every log line, CSV export and table it later appears in. They are
refused at the edge, once, rather than escaped at each of the places they
would eventually cause trouble.
"""

from __future__ import annotations

import unicodedata


def _control_characters(value: str, allowed: set[str]) -> list[str]:
    """The control characters present, named, for a message worth reading."""
    found = []
    for ch in value:
        if ch in allowed:
            continue
        if unicodedata.category(ch) == "Cc":
            found.append("NUL" if ch == "\x00" else f"0x{ord(ch):02x}")
    return sorted(set(found))


def _refuse_controls(cleaned: str, allowed: set[str], field: str) -> str:
    bad = _control_characters(cleaned, allowed)
    if bad:
        raise ValueError(
            f"{field} must not contain control characters ({', '.join(bad)})"
        )
    return cleaned


def clean_text(value: str, *, field: str = "value") -> str:
    """Strip it; refuse it if it is then empty or carries a control character.

    For a single-line field: a name, a username, a label.
    """
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field} must not be blank")
    return _refuse_controls(cleaned, set(), field)


def clean_lines(value: str, *, field: str = "value") -> str:
    """As `clean_text`, but a newline is allowed: text a program wrote, one entry
    a line - a browser's stack trace. Every engine separates its frames with a
    bare newline, so a tab or a carriage return there was put in by hand."""
    return _refuse_controls(value.strip(), {"\n"}, field)
