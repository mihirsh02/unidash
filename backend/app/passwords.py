"""What counts as an acceptable password here.

The rule has to hold in four places - the first-admin setup screen, creating a
user, an admin setting someone else's password, and a person changing their
own - and a rule spelt out four times is a rule that will eventually disagree
with itself. So it is written once, here, and those four places call it.

There is a second copy in ``src/lib/password.js``, because the dashboard shows
you whether what you are typing passes before you submit it and generates a
password that does. That copy is a convenience; **this** one decides. The two
are kept honest by ``backend/tests/test_passwords.py`` and
``tests/password.test.js``, which assert the same table of cases.

What is required
----------------
A lower-case letter, an upper-case letter, a digit, and a punctuation mark -
the four classes, so the search space is not one alphabet wide.

What is refused
---------------
Runs. Three or more characters that simply step along something a hand already
knows: the alphabet, the digits, or a row of a QWERTY keyboard, forwards or
backwards. ``abc``, ``321``, ``qwe`` and ``asd`` are all the same weakness -
they are not chosen, they are swiped - and a cracking dictionary has walked
every one of them long before it starts guessing at random. The same goes for
a character repeated three times.

What is NOT checked here
------------------------
Whether the password has been breached elsewhere. That needs a corpus this
install does not have and a network call it should not make, and pretending to
check it would be worse than saying plainly that it is not checked.
"""

from __future__ import annotations

import unicodedata

#: Shortest allowed. Deliberately the value the API already advertised rather
#: than a longer one: raising the floor silently would reject passwords an
#: operator had already been told were acceptable. The four required classes
#: are what this change adds, not a new length.
MIN_LENGTH = 8

#: Longest allowed, matching the field limits in api/accounts.py and api/session.py. A cap exists at all
#: because every candidate is argon2-hashed, and hashing is deliberately slow.
MAX_LENGTH = 256

#: Punctuation that counts as a "special character". Spelt out rather than
#: taken from `string.punctuation` so that what the dashboard offers, what the
#: generator draws from and what this accepts are visibly the same set.
SPECIALS = "!@#$%^&*()-_=+[]{};:,.?/~"

LOWER = "abcdefghijklmnopqrstuvwxyz"
UPPER = LOWER.upper()
DIGITS = "0123456789"

#: The tracks a run can follow. Keyboard rows are here alongside the alphabet
#: because "qwe" is typed by the same reflex as "abc" and is no harder to
#: guess; leaving them out would pass exactly the passwords people reach for
#: when told to add letters.
_TRACKS = (
    LOWER,
    DIGITS,
    "qwertyuiop",
    "asdfghjkl",
    "zxcvbnm",
)

#: How many characters may step along a track before it counts as a run. Two is
#: fine ("ab" carries no information about the third character); three is a
#: slide.
MAX_RUN = 2


def _normalise(password: str) -> str:
    """NFKC, so a password is judged as it is displayed.

    Without this, a full-width digit or a decomposed accent would be counted in
    a different class from the character it looks identical to, and a password
    could pass here and fail on the next machine to normalise it.
    """
    return unicodedata.normalize("NFKC", password or "")


def find_run(password: str) -> str | None:
    """The first slide along a known track, or None.

    Case-folded, because ``Abc`` is the same three keystrokes as ``abc``, and
    checked in both directions, because ``cba`` is walked by a dictionary just
    as cheaply as ``abc``.
    """
    low = _normalise(password).lower()
    if len(low) <= MAX_RUN:
        return None
    for track in _TRACKS:
        for line in (track, track[::-1]):
            for i in range(len(line) - MAX_RUN):
                chunk = line[i : i + MAX_RUN + 1]
                if chunk in low:
                    return chunk
    return None


def find_repeat(password: str) -> str | None:
    """The first character repeated more than MAX_RUN times, or None."""
    low = _normalise(password).lower()
    run = 1
    for i in range(1, len(low)):
        if low[i] == low[i - 1]:
            run += 1
            if run > MAX_RUN:
                return low[i] * run
        else:
            run = 1
    return None


def problems(password: str) -> list[str]:
    """Everything wrong with this password, in the order a person would fix it.

    A list rather than a single message, and every failure at once rather than
    the first: being told "needs a number", adding one, and then being told
    "needs a symbol" is the interaction that makes people append ``1!`` and
    stop thinking.
    """
    text = _normalise(password)
    found: list[str] = []

    if len(text) < MIN_LENGTH:
        found.append(f"must be at least {MIN_LENGTH} characters")
    if len(text) > MAX_LENGTH:
        found.append(f"must be at most {MAX_LENGTH} characters")
    if not any(c.islower() for c in text):
        found.append("needs a lower-case letter")
    if not any(c.isupper() for c in text):
        found.append("needs an upper-case letter")
    if not any(c.isdigit() for c in text):
        found.append("needs a number")
    if not any(c in SPECIALS for c in text):
        found.append("needs a special character, one of " + SPECIALS)

    run = find_run(text)
    if run:
        # The offending run is NOT quoted back. It is a verbatim slice of the
        # password, and this message travels into a 422 body and an access log.
        # The browser's copy of the rule shows it, where it is already on the
        # screen of the person who typed it.
        found.append(
            f"has more than {MAX_RUN} characters in a row running along the "
            "alphabet, the digits or a keyboard row"
        )
    repeat = find_repeat(text)
    if repeat:
        found.append(f"repeats one character more than {MAX_RUN} times in a row")

    return found


def is_acceptable(password: str) -> bool:
    return not problems(password)


def check(password: str) -> str:
    """Return the password, or raise ValueError saying everything wrong with it.

    Shaped for a Pydantic validator, so the four request models that accept a
    password all reject the same things with the same words, and none of them
    can quietly grow its own idea of what is allowed. FastAPI turns the
    ValueError into a 422 naming the field.
    """
    found = problems(password)
    if found:
        raise ValueError("password " + "; ".join(found))
    return password


def describe() -> str:
    """The rule in one sentence, for an error message or a form hint."""
    return (
        f"At least {MIN_LENGTH} characters, with a lower-case letter, an "
        "upper-case letter, a number and a special character, and no more than "
        f"{MAX_RUN} characters in a row running along the alphabet, the digits "
        "or a keyboard row."
    )

