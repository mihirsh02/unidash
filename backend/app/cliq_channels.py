"""Where UniDash posts in Zoho Cliq, kept by the admin panel (Cliq notifications).

Two kinds of target, both an incoming-webhook link Cliq hands out:

  channel   a channel's webhook (…/api/v2/channelsbyname/<channel>/message):
            the message appears in that channel, from UniDash.
  bot       a bot's webhook (…/api/v2/bots/<bot>/incoming): the message goes
            to everyone subscribed to that bot, as a direct message.

There used to be one channel, UNIDASH_CLIQ_WEBHOOK_URL: a setting in the
settings volume, changed from a shell and applied by a restart. The people
who want the alerts in their own channel are not the people with a shell on
the host, so the targets are rows now - added, renamed and removed on the
panel, by a Super Admin, taking effect on the next message (notify reads
them as it sends). The setting still works and is still posted to.

What goes where: every alert and every note (an acknowledgement, a silence)
goes to every target. The weekly digest and the monthly report - long cards,
one a week and one a month - go to the DEFAULT target when one is set, and
to every target while none is (notify.report_urls). Any target can be sent
either report on demand from its row, whatever the default is.

A webhook link is a credential - anyone holding it can post as UniDash - so
it is never read back whole. The list shows each link with its key masked
(`masked`): enough to tell the targets apart, since Cliq puts the channel's
or the bot's name in the path, and not enough to post with.

Super Admin only (require_admin), like the rest of the admin panel: a target
receives every alert on both sides, so no side admin may add one.
"""

from __future__ import annotations

import logging
import re
import urllib.error
import urllib.parse
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, status
from pydantic import BaseModel, Field

from . import digest, monthly, notify
from .auth import Principal, require_admin, username_of
from .db import db
from .digest import DigestError

log = logging.getLogger("unidash.cliq_channels")

router = APIRouter()

#: Where an incoming webhook lives: Zoho's own hosts, over https, and nowhere
#: else. The relay posts whatever is here from inside the stack, so a URL
#: pointing anywhere else would make UniDash post its alerts to that place.
CLIQ_HOST = re.compile(r"^(?:[a-z0-9-]+\.)*zoho(?:cliq)?\.(?:com|in|eu|com\.au|com\.cn|jp|sa|ca|uk)$")

KINDS = ("channel", "bot")
NAME_MAX = 60

Kind = Literal["channel", "bot"]

#: What a target can choose to receive. Alerts by severity, the all-clear
#: when one resolves (sent only where its severity is taken too), and the
#: dashboard's notes - acknowledgements and silences. The reports are not
#: here: where they go is the default's job.
TOPICS = ("critical", "warning", "info", "resolved", "notes")
Topic = Literal["critical", "warning", "info", "resolved", "notes"]


class TargetCreate(BaseModel):
    name: str = Field(min_length=1, max_length=NAME_MAX, pattern=r"\S")
    url: str = Field(min_length=12, max_length=2000)
    kind: Kind = "channel"


class TargetChange(BaseModel):
    """A rename, or making this the default - one or both."""
    name: Optional[str] = Field(default=None, min_length=1, max_length=NAME_MAX, pattern=r"\S")
    default: Optional[bool] = None
    topics: Optional[list[Topic]] = None


def check_url(url: str, kind: str) -> str:
    """The URL as it will be stored, or a 422's reason. https, a Zoho host,
    and the path of the kind asked for: a bot's link in the channels section
    would post to the bot's subscribers, not a channel, and the person
    would wait for a message that arrives somewhere else. The shape of a
    webhook, not a proof of one; `test` is the proof."""
    url = url.strip()
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https":
        raise HTTPException(status_code=422, detail="A Cliq webhook link starts with https://")
    if not parts.hostname or not CLIQ_HOST.match(parts.hostname.lower()):
        raise HTTPException(status_code=422, detail="Not a Zoho Cliq link: the host should be cliq.zoho.com or another Zoho domain")
    if len(parts.path) < 2:
        raise HTTPException(status_code=422, detail="That is Cliq's front page, not a webhook link")
    is_bot = "/bots/" in parts.path
    if kind == "bot" and not is_bot:
        raise HTTPException(status_code=422, detail="A bot's webhook link has /bots/<name>/incoming in it; this looks like a channel's")
    if kind == "channel" and is_bot:
        raise HTTPException(status_code=422, detail="That is a bot's webhook link; add it under Bot")
    return url


def masked(url: str) -> str:
    """The link with its key hidden: host and path, the query's values
    replaced by dots. cliq.zoho.com/company/123/api/v2/channelsbyname/ops/message?zapikey=••••"""
    parts = urllib.parse.urlsplit(url)
    query = "&".join(f"{k}=••••" for k, _ in urllib.parse.parse_qsl(parts.query, keep_blank_values=True))
    return parts.netloc + parts.path + (f"?{query}" if query else "")


def _iso(at) -> Optional[str]:
    return at.astimezone(timezone.utc).isoformat() if isinstance(at, datetime) else at


def _view(row) -> dict:
    target_id, name, url, kind, is_default, added_by, added_at, topics = row
    return {"id": target_id, "name": name, "link": masked(url), "kind": kind, "default": bool(is_default),
            "added_by": added_by, "added_at": _iso(added_at),
            "topics": [t for t in TOPICS if topics is None or t in topics]}


def _row_or_404(target_id: int):
    rows = db.query(
        "SELECT id, name, url, kind, is_default, added_by, added_at, topics FROM cliq_channels WHERE id = %s",
        (target_id,),
    )
    if not rows:
        raise HTTPException(status_code=404, detail="No such channel or bot")
    return rows[0]


@router.get("/api/admin/cliq-channels")
def list_targets(_: Principal | None = Depends(require_admin)):
    """Every target, oldest first, each link masked; whether the setting's
    URL is also in use; and whether sends are a dry run."""
    rows = db.query("SELECT id, name, url, kind, is_default, added_by, added_at, topics FROM cliq_channels ORDER BY id")
    return {"channels": [_view(r) for r in rows], "setting": bool(notify.CLIQ_URL), "dry_run": notify.DRY_RUN}


@router.post("/api/admin/cliq-channels", status_code=status.HTTP_201_CREATED)
def add_target(body: TargetCreate, principal: Principal | None = Depends(require_admin)):
    """Add a channel or a bot. The same link twice is a 409, whatever it is named."""
    url = check_url(body.url, body.kind)
    if url == notify.CLIQ_URL:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="That is the link in the settings already")
    if db.query("SELECT 1 FROM cliq_channels WHERE url = %s", (url,)):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="That link is on the list already")
    actor = username_of(principal)
    rows = db.query(
        "INSERT INTO cliq_channels (name, url, kind, added_by) VALUES (%s, %s, %s, %s) "
        "RETURNING id, name, url, kind, is_default, added_by, added_at, topics",
        (body.name.strip(), url, body.kind, actor),
    )
    view = _view(rows[0])
    db.audit("cliq.channel_added", actor=actor, subject=view["name"], kind=body.kind, link=view["link"])
    return view


@router.patch("/api/admin/cliq-channels/{target_id}")
def change_target(body: TargetChange, target_id: int = Path(ge=1), principal: Principal | None = Depends(require_admin)):
    """Rename it, or make it the default (there is at most one; `default:
    false` clears it, and the reports go to every target again), or choose
    which notifications it receives (`topics`, a subset of TOPICS)."""
    row = _row_or_404(target_id)
    actor = username_of(principal)
    if body.name is None and body.default is None and body.topics is None:
        raise HTTPException(status_code=422, detail="Nothing to change: a name, default, or topics")
    audits: list[tuple] = []
    # One transaction: the old default is cleared and the new one set as one
    # change, so the unique index on the default never sees two. The audit
    # rows are written after it - the transaction holds the lock they need.
    with db.transaction() as cur:
        if body.name is not None and body.name.strip() != row[1]:
            cur.execute("UPDATE cliq_channels SET name = %s WHERE id = %s", (body.name.strip(), target_id))
            audits.append(("cliq.channel_renamed", body.name.strip(), {"was": row[1]}))
        if body.default is True:
            cur.execute("UPDATE cliq_channels SET is_default = false WHERE is_default")
            cur.execute("UPDATE cliq_channels SET is_default = true WHERE id = %s", (target_id,))
            audits.append(("cliq.channel_default", row[1], {}))
        elif body.default is False and row[4]:
            cur.execute("UPDATE cliq_channels SET is_default = false WHERE id = %s", (target_id,))
            audits.append(("cliq.channel_default_cleared", row[1], {}))
        if body.topics is not None:
            # Stored in TOPICS' order, once each, so the audit reads the same
            # whichever order the boxes were ticked in.
            topics = [t for t in TOPICS if t in body.topics]
            cur.execute("UPDATE cliq_channels SET topics = %s WHERE id = %s", (topics, target_id))
            audits.append(("cliq.channel_topics", row[1], {"topics": ",".join(topics) or "none"}))
    for action, subject, detail in audits:
        db.audit(action, actor=actor, subject=subject, **detail)
    return _view(_row_or_404(target_id))


@router.delete("/api/admin/cliq-channels/{target_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_target(target_id: int = Path(ge=1), principal: Principal | None = Depends(require_admin)):
    rows = db.query("DELETE FROM cliq_channels WHERE id = %s RETURNING name, url, kind", (target_id,))
    if not rows:
        raise HTTPException(status_code=404, detail="No such channel or bot")
    db.audit("cliq.channel_removed", actor=username_of(principal), subject=rows[0][0], kind=rows[0][2], link=masked(rows[0][1]))


@router.post("/api/admin/cliq-channels/{target_id}/test")
def test_target(target_id: int = Path(ge=1), principal: Principal | None = Depends(require_admin)):
    """Post a line to this one target, so the person adding it sees it arrive
    - the proof the link is a webhook, and the right one."""
    row = _row_or_404(target_id)
    name, url, kind = row[1], row[2], row[3]
    actor = username_of(principal)
    where = "here" if kind == "channel" else "to this bot's subscribers"
    text = f"UniDash will post its alerts {where}. Test sent by {actor or 'the admin panel'}."
    if notify.DRY_RUN:
        log.warning("cliq test to %s (not sent: dry run): %s", name, text)
        return {"delivered": False, "reason": "dry-run"}
    try:
        code = notify._post(url, {"text": text, "bot": notify._bot()})
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", "replace")[:300].strip()
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Cliq did not take it: HTTP {err.code} {body}".strip()) from err
    except (urllib.error.URLError, TimeoutError) as err:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Cliq did not take it: {err}") from err
    db.audit("cliq.channel_tested", actor=actor, subject=name)
    return {"delivered": True, "status": code}


def _push(target_id: int, principal, what: str, build) -> dict:
    """One report to one target, now. `build(zone)` returns (card, message).
    Does not count as the week's or the month's: the scheduled one still goes."""
    row = _row_or_404(target_id)
    name, url = row[1], row[2]
    zone = digest.local_zone()
    try:
        card, message = build(zone)
        result = digest.post_to_cliq(card, message, what, urls=[url])
    except DigestError as err:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(err)) from err
    except ValueError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err
    db.audit(f"cliq.{what.split()[0]}_pushed", actor=username_of(principal), subject=name,
             delivered=bool(result.get("delivered")), reason=result.get("reason"))
    return {key: value for key, value in result.items() if key in ("delivered", "reason", "status")}


@router.post("/api/admin/cliq-channels/{target_id}/digest")
def push_digest(target_id: int = Path(ge=1), principal: Principal | None = Depends(require_admin)):
    """The last seven days' digest, to this target alone."""
    def build(zone):
        data = digest.gather(link=digest.dashboard_url())
        return digest.build_digest_card(data, zone), digest.format_digest(data, zone)
    return _push(target_id, principal, "weekly digest", build)


@router.post("/api/admin/cliq-channels/{target_id}/monthly")
def push_monthly(target_id: int = Path(ge=1), principal: Principal | None = Depends(require_admin)):
    """The previous calendar month's report, to this target alone."""
    def build(zone):
        year, mon = monthly.previous_month(datetime.now(zone))
        data = monthly.gather(year, mon, zone=zone, link=digest.dashboard_url())
        return monthly.build_card(data, zone), monthly.format_report(data, zone)
    return _push(target_id, principal, "monthly report", build)
