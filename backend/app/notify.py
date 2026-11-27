"""Alertmanager webhook -> Zoho Cliq.

Alertmanager can post a webhook, but it posts *its* JSON schema, and Cliq's
incoming webhooks expect a Cliq message. Something has to translate, and a
small endpoint here is the least machinery: the backend is already running, and
this keeps the Cliq webhook URL — which is a credential, anyone holding it can
post to the channel — out of alertmanager.yml and out of git.

Delivery is best-effort by design. If Cliq is unreachable the alert is not
lost: Prometheus still holds it, Alertmanager will retry on its next
group_interval, and the dashboard's "Active alerts" panel shows it regardless.
An exception here must not become a retry storm, so failures answer 502 and are
logged rather than raised.

What is sent is a Cliq card (build_card): one alert as labelled fields, a
group as a field or a bullet per host, each with a button back to the
dashboard. Only formatting
Cliq was seen to render in a card is used - bold, italic, emoji, tables,
labels, lists; not quotes, bullets typed as "- " or inline code, which it
prints literally or in red. If Cliq ever refuses the card, the same alert goes
again as plain text (format_message), so a formatting problem cannot lose one.

Configure with:
  UNIDASH_CLIQ_WEBHOOK_URL   the incoming-webhook URL from Cliq
  UNIDASH_WEBHOOK_TOKEN      shared secret; must match alertmanager.yml
  UNIDASH_NOTIFY_DRY_RUN=1   log the message instead of sending it
"""

from __future__ import annotations

import base64
import json
import logging
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Header, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from . import env_bool, env_str
from . import observability as obs
from .auth import require_bearer
from .db import db

log = logging.getLogger("unidash.notify")

router = APIRouter()

CLIQ_URL = env_str("UNIDASH_CLIQ_WEBHOOK_URL")
WEBHOOK_TOKEN = env_str("UNIDASH_WEBHOOK_TOKEN")
DRY_RUN = env_bool("UNIDASH_NOTIFY_DRY_RUN")
TIMEOUT_SECONDS = 10

#: The picture Cliq shows beside every UniDash message: the dashboard's bolt
#: mark, 256px square (Cliq crops it to a circle). Sent inside the message as
#: a data: URI, because Cliq fetches a bot image URL from Zoho's servers and
#: this dashboard is not reachable from the internet - and hosting it anywhere
#: else would add a service. Cliq renders the data URI; checked in the channel.
#: UNIDASH_CLIQ_BOT_IMAGE overrides it with an https URL, or "off" sends none.
AVATAR_FILE = Path(__file__).resolve().parent / "assets" / "cliq-avatar.png"


def _bot_image() -> Optional[str]:
    """What goes in the message's bot.image: the setting's URL, nothing when it
    says "off", else the bundled picture. None if the file is missing - the
    alert matters more than its picture."""
    chosen = (env_str("UNIDASH_CLIQ_BOT_IMAGE") or "").strip()
    if chosen.lower() == "off":
        return None
    if chosen.lower().startswith("https://"):
        return chosen
    try:
        return "data:image/png;base64," + base64.b64encode(AVATAR_FILE.read_bytes()).decode("ascii")
    except OSError:
        log.warning("cliq avatar %s is missing; sending without a picture", AVATAR_FILE)
        return None


BOT_IMAGE = _bot_image()


def _bot() -> dict[str, str]:
    return {"name": "UniDash", **({"image": BOT_IMAGE} if BOT_IMAGE else {})}


# Alertmanager sends a group at a time, and a group can be large — a rack losing
# power is one alert per host. Name a handful and count the rest rather than
# posting a wall of text into a chat channel.
MAX_LISTED = 8


class Alert(BaseModel):
    """One alert inside an Alertmanager group. Extra fields are ignored."""

    status: str = "firing"
    labels: dict[str, str] = {}
    annotations: dict[str, str] = {}
    startsAt: Optional[str] = None
    # Alertmanager's zero time ("0001-01-01T00:00:00Z") while firing; when it
    # resolved, once it has.
    endsAt: Optional[str] = None
    # Alertmanager's identity for the alert, which is what an acknowledgement
    # is keyed on (acks.py).
    fingerprint: Optional[str] = None


class AlertGroup(BaseModel):
    """Alertmanager's webhook payload (version 4)."""

    status: str = "firing"
    receiver: str = ""
    externalURL: str = ""
    groupLabels: dict[str, str] = {}
    commonLabels: dict[str, str] = {}
    commonAnnotations: dict[str, str] = {}
    alerts: list[Alert] = []


def _require_token(request: Request, authorization: Optional[str]) -> None:
    """Reject anything that is not Alertmanager - see auth.require_bearer.

    A wrong token counts against the caller's address like a wrong password
    does, so the webhook secret cannot be guessed at without limit."""
    require_bearer(
        request, authorization, WEBHOOK_TOKEN, setting="UNIDASH_WEBHOOK_TOKEN", what="webhook"
    )


def _when(stamp: Optional[str]) -> Optional[datetime]:
    """An Alertmanager RFC3339 time, or None for missing, unparseable or the
    zero time it sends for "not yet"."""
    if not stamp:
        return None
    try:
        at = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.year > 1 else None


def _span(seconds: int) -> str:
    """"<1m", "12m", "1h 26m", "2d 3h"."""
    if seconds < 60:
        return "<1m"
    if seconds < 3600:
        return f"{seconds // 60}m"
    if seconds < 86400:
        return f"{seconds // 3600}h {(seconds % 3600) // 60}m"
    return f"{seconds // 86400}d {(seconds % 86400) // 3600}h"


def _age(starts_at: Optional[str]) -> str:
    """"for 12m", from Alertmanager's RFC3339 start time."""
    started = _when(starts_at)
    if started is None:
        return ""
    return "for " + _span(int((datetime.now(timezone.utc) - started).total_seconds()))


def _lasted(alert: "Alert") -> str:
    """How long a resolved alert was firing: "1h 47m", or "" if unknown."""
    started, ended = _when(alert.startsAt), _when(alert.endsAt)
    if started is None or ended is None or ended < started:
        return ""
    return _span(int((ended - started).total_seconds()))


def format_message(group: AlertGroup) -> str:
    """Render one Alertmanager group as a Cliq message.

    Deliberately plain: the point is that someone reading a phone notification
    can tell what broke, where, and whether it is still broken.
    """
    firing = group.status == "firing"
    icon = "🔴" if firing else "✅"
    name = group.groupLabels.get("alertname") or group.commonLabels.get("alertname") or "alert"
    severity = group.commonLabels.get("severity", "")
    count = len(group.alerts)

    head = f"{icon} *{'FIRING' if firing else 'RESOLVED'}: {name}*"
    if severity:
        head += f" ({severity})"
    if count > 1:
        head += f" — {count} alerts"

    lines = [head]
    for alert in group.alerts[:MAX_LISTED]:
        host = (
            alert.labels.get("server_name")
            or alert.labels.get("instance")
            or group.commonLabels.get("instance")
            or "unknown host"
        )
        summary = alert.annotations.get("summary") or alert.annotations.get("description") or name
        age = _age(alert.startsAt) if firing else ""
        acked = _acknowledged(alert) if firing else None
        lines.append(f"• {host} — {summary}" + (f" ({age})" if age else "")
                     + (f" \u00b7 acknowledged by {acked}" if acked else ""))

    if count > MAX_LISTED:
        lines.append(f"• …and {count - MAX_LISTED} more")

    return "\n".join(lines)


# --- The Cliq card ---------------------------------------------------------------

# Emoji, because they are the only colour a card has: Cliq draws each as a
# coloured dot, in the title and in a table cell alike.
SEVERITY_DOT = {"critical": "\U0001F534", "warning": "\U0001F7E0", "info": "\U0001F535"}
RESOLVED_DOT = "\u2705"
UNKNOWN_DOT = "\u26AA"

# Cliq truncates a long button label ("Open anish..."); keep them short.
BUTTON_LABEL_MAX = 20


def _dashboard(group: AlertGroup) -> Optional[str]:
    """The dashboard's address, from Alertmanager's own: it runs at
    <dashboard>/alertmanager/ (docker-compose.yml, --web.external-url), so the
    dashboard is one level up. None when Alertmanager does not say, and then
    the card goes without buttons rather than linking somewhere wrong."""
    url = (group.externalURL or "").rstrip("/")
    if not url.startswith(("https://", "http://")):
        return None
    if url.endswith("/alertmanager"):
        url = url[: -len("/alertmanager")]
    return url or None


def _human(name: str) -> str:
    """"HighMemoryWindows" -> "High Memory Windows", for a rule without a title."""
    out = []
    for i, ch in enumerate(name):
        if i and ch.isupper() and not name[i - 1].isupper():
            out.append(" ")
        out.append(ch)
    return "".join(out) or "Alert"


def _host(alert: Alert, group: AlertGroup) -> str:
    return (
        alert.labels.get("server_name")
        or alert.labels.get("instance")
        or group.commonLabels.get("instance")
        or alert.labels.get("job")
        or ""
    )


def _inventory(server_id: Optional[str]) -> dict[str, str]:
    """Address and domain for one server, from the inventory: the alert's
    labels carry neither, and they are the first two things someone reading
    "anish is unreachable" on a phone wants - which IP to try, whose machine.

    Best effort. The relay runs inside the API, so the stores are there; if
    anything about the lookup fails, the card goes without the two fields
    rather than the alert going without a card."""
    if not server_id:
        return {}
    try:
        from .api.deps import domain_store, store

        server = store.get(server_id)
        if server is None:
            return {}
        out: dict[str, str] = {}
        # One address, as everywhere else: the one the machine reported most
        # recently - the network it is on, or was last on - and the primary
        # for a row nothing has announced (store._by_freshness). Alone, with
        # no "+1 more": a value too wide for half the grid takes a whole row
        # in Cliq and leaves Server stranded above it.
        from .store import _by_freshness

        latest = _by_freshness(list(server.addresses), dict(server.address_seen or {}))
        if latest and server.port:
            out["Address"] = f"{latest[0]}:{server.port}"
        elif server.targets:
            out["Address"] = server.targets[0]
        if server.domain:
            domain = domain_store.get(server.domain)
            if domain is not None:
                out["Domain"] = domain.name
        return out
    except Exception:  # a lookup must never stop an alert
        log.debug("cliq card: no inventory details for %s", server_id, exc_info=True)
        return {}


def _acknowledged(alert: Alert) -> Optional[str]:
    """"mihir, 14:05" when somebody has acknowledged this alert, else None.

    Looked up as the card is built, so a repeat notification of an alert
    somebody took an hour ago says so. The time is the ops zone's (TZ), the
    one the rest of the stack's schedules are read in. Best effort, like
    _inventory: a lookup that fails sends the card without the line.
    """
    if not alert.fingerprint:
        return None
    try:
        from .acks import ack_store
        from .maintenance import ops_zone

        ack = ack_store.get(alert.fingerprint)
        if not ack:
            return None
        at = datetime.fromisoformat(str(ack["at"]).replace("Z", "+00:00")).astimezone(ops_zone())
        return f"{ack.get('by') or 'someone'}, {at:%H:%M}"
    except Exception:  # an acknowledgement must never stop an alert
        log.debug("cliq card: no acknowledgement for %s", alert.fingerprint, exc_info=True)
        return None


def _button(label: str, url: str) -> dict[str, Any]:
    if len(label) > BUTTON_LABEL_MAX:
        label = label[: BUTTON_LABEL_MAX - 1] + "\u2026"
    return {"label": label, "type": "+", "action": {"type": "open.url", "data": {"web": url}}}


def _since(alert: Alert, firing: bool) -> str:
    """"1h 26m" firing for, or how long a resolved one lasted."""
    return _age(alert.startsAt).removeprefix("for ") if firing else _lasted(alert)


def build_card(group: AlertGroup) -> dict[str, Any]:
    """Render one Alertmanager group as a Cliq card.

    One alert: its summary as the title ("mihir memory at 97% - warning",
    after a severity dot) and every fact as a labelled field. A group: "High
    memory on 3 servers", the hosts named in the text, and one labelled field
    per host with its reading beside a severity dot (a bullet each when the
    rule has no reading), the overflow as a list. Resolved mirrors the same
    shapes with a check and how long it lasted. The reading and the limit come from
    the rules' `value` and `threshold` annotations (alert.rules.yml), so a rule
    without them simply has no such field or column.
    """
    firing = group.status == "firing"
    alerts = group.alerts or [Alert(status=group.status)]
    rule = group.groupLabels.get("alertname") or group.commonLabels.get("alertname") or "alert"
    severity = group.commonLabels.get("severity", "")
    dot = SEVERITY_DOT.get(severity, UNKNOWN_DOT) if firing else RESOLVED_DOT
    name = group.commonAnnotations.get("title") or alerts[0].annotations.get("title") or _human(rule)
    base = _dashboard(group)
    footer = {"type": "text", "title": "", "data": f"_{rule} \u00b7 UniDash_"}
    buttons: list[dict[str, Any]] = []

    if len(alerts) == 1:
        alert = alerts[0]
        host = _host(alert, group)
        summary = alert.annotations.get("summary") or name
        if firing:
            title = f"{dot} {summary}" + (f" \u00b7 {severity}" if severity else "")
            text = alert.annotations.get("description") or f"*{summary}*"
            acked = _acknowledged(alert)
            if acked:
                text += f"\n_Acknowledged by {acked}_"
        else:
            title = f"{dot} Resolved: {summary}"
            lasted = _lasted(alert)
            text = "*Back to normal*" + (f" after {lasted}." if lasted else ".")
        extra = _inventory(alert.labels.get("server_id"))
        fields: list[dict[str, str]] = []
        if host:
            fields.append({"Server": host})
        if extra.get("Address"):
            fields.append({"Address": extra["Address"]})
        if alert.annotations.get("value"):
            fields.append({"Reading" if firing else "Last reading": f"*{alert.annotations['value']}*"})
        if alert.annotations.get("threshold"):
            fields.append({"Limit": alert.annotations["threshold"]})
        since = _since(alert, firing)
        if since:
            fields.append({"Firing for" if firing else "Lasted": since})
        if extra.get("Domain"):
            fields.append({"Domain": extra["Domain"]})
        slides: list[dict[str, Any]] = []
        if fields:
            slides.append({"type": "label", "title": "Details", "data": fields})
        slides.append(footer)
        if base:
            server_id = alert.labels.get("server_id")
            if server_id and host:
                buttons.append(_button(f"Open {host}", f"{base}/#/server/{server_id}"))
            buttons.append(_button("All alerts" if server_id else "Open UniDash", f"{base}/"))
    else:
        count = len(alerts)
        noun = "servers" if any(a.labels.get("server_name") for a in alerts) else "alerts"
        hosts = [_host(a, group) or "?" for a in alerts]
        shown = hosts[:3]
        names = (", ".join(shown[:-1]) + " and " + shown[-1]) if len(hosts) <= 3 else (
            ", ".join(shown) + f" and {len(hosts) - 3} more")
        description = group.commonAnnotations.get("description")
        limit = group.commonAnnotations.get("threshold")
        if firing:
            title = f"{dot} {name} on {count} {noun}" + (f" \u00b7 {severity}" if severity else "")
            text = f"{count} {noun}: {names}" + (f" \u00b7 limit {limit}" if limit and not description else "")
            if description:
                text += "\n" + description
        else:
            title = f"{dot} Resolved: {name} on {count} {noun}"
            text = f"*Back to normal* on {names}."
        # No table: Cliq stretches any card holding one to the full width of
        # the chat, however narrow the table. With a reading, one labelled
        # field per host - the same compact grid as a single alert's; without
        # one (a server down, a service stopped) a bullet each reads better.
        listed = alerts[:MAX_LISTED]
        if any(a.annotations.get("value") for a in alerts):
            fields = []
            for alert in listed:
                value = alert.annotations.get("value") or "-"
                since = _since(alert, firing)
                if firing:
                    acked = _acknowledged(alert)
                    entry = f"{dot} *{value}*" + (f" \u00b7 {since}" if since else "") + (
                        f" \u00b7 ack {acked}" if acked else "")
                else:
                    entry = f"was {value}" + (f" \u00b7 lasted {since}" if since else "")
                fields.append({_host(alert, group) or "?": entry})
            slides = [{"type": "label", "title": "Affected" if firing else "Resolved", "data": fields}]
        else:
            items = []
            for alert in listed:
                since = _since(alert, firing)
                acked = _acknowledged(alert) if firing else None
                items.append(f"*{_host(alert, group) or '?'}*"
                             + (f" \u00b7 {'for' if firing else 'lasted'} {since}" if since else "")
                             + (f" \u00b7 acknowledged by {acked}" if acked else ""))
            slides = [{"type": "list", "title": "Affected" if firing else "Resolved", "data": items}]
        if count > MAX_LISTED:
            rest = hosts[MAX_LISTED:]
            items = rest[:10] + ([f"\u2026and {len(rest) - 10} more"] if len(rest) > 10 else [])
            slides.append({"type": "list", "title": f"And {len(rest)} more", "data": items})
        slides.append(footer)
        if base:
            buttons.append(_button("Open in UniDash", f"{base}/"))

    card: dict[str, Any] = {
        "text": text,
        "bot": _bot(),
        "card": {"title": title, "theme": "modern-inline"},
        "slides": slides,
    }
    if buttons:
        card["buttons"] = buttons[:5]
    return card


def channel_urls(*topics: str) -> list[str]:
    """Every channel a message goes to: the setting's URL, then the admin
    panel's channels (cliq_channels, oldest first), each once.

    Read when a message is sent, not when the module loads, so a channel
    added in the panel receives the next alert without a restart. A database
    that cannot be read costs the panel's channels for that one message, not
    the message: the setting's URL is still posted to, and the failure is
    logged where the alert's own would be.

    `topics` narrows it to the targets that take every one of them
    (cliq_channels.TOPICS); a target with no choice saved takes everything,
    and so does the setting's URL, which has nowhere to save one.
    """
    urls: list[str] = [CLIQ_URL] if CLIQ_URL else []
    try:
        rows = db.query("SELECT url, topics FROM cliq_channels ORDER BY id") if db.configured else []
    except Exception as err:
        log.warning("the Cliq channels could not be read; sending to the setting's URL only: %s", err)
        rows = []
    for url, wanted in rows:
        if wanted is not None and not set(topics) <= set(wanted):
            continue
        if url and url not in urls:
            urls.append(url)
    return urls


def group_topics(group: AlertGroup) -> tuple[str, ...]:
    """What a target must take to be sent this group: its severity, and
    "resolved" too when it is the all-clear. A severity outside the three
    asks for nothing, so it still reaches every target rather than none."""
    severity = group.commonLabels.get("severity", "")
    topics = (severity,) if severity in ("critical", "warning", "info") else ()
    return topics + (("resolved",) if group.status == "resolved" else ())


def report_urls() -> list[str]:
    """Where the weekly digest and the monthly report go: the admin panel's
    default target alone when one is set, else every channel (channel_urls).
    Alerts and notes never use this; they go everywhere."""
    try:
        rows = db.query("SELECT url FROM cliq_channels WHERE is_default") if db.configured else []
    except Exception as err:
        log.warning("the Cliq default could not be read; the report goes to every channel: %s", err)
        rows = []
    return [rows[0][0]] if rows else channel_urls()


def _failure_reason(err: BaseException) -> str:
    if isinstance(err, urllib.error.HTTPError):
        return "http_error"
    return "timeout" if isinstance(err, TimeoutError) or "timed out" in str(err) else "unreachable"


def deliver(card: dict[str, Any], message: str, what: str, urls: Optional[list[str]] = None) -> dict[str, Any]:
    """Post one message to every channel (or to `urls`): the card, or the plain text when
    Cliq refuses the card's shape (HTTP 400 - a warning, not a counted
    failure: the message still arrives). Each channel is tried whatever the
    one before it did; a failure is counted where UniDashNotificationsFailing
    looks. Raises the last failure only if NO channel took the message, so
    one dead webhook does not stop the others and a message that reached
    somewhere is not reported as lost.

    Returns {"delivered": True, "status": the first code, "channels": how
    many took it, "failed": how many did not} - the shape the digest and the
    monthly report have always answered with, plus the two counts.
    """
    statuses: list[int] = []
    failed: list[BaseException] = []
    for url in channel_urls() if urls is None else urls:
        try:
            try:
                statuses.append(_post(url, card))
            except urllib.error.HTTPError as err:
                if err.code != 400:
                    raise
                log.warning("cliq refused the %s card (%s); sending plain text instead", what, err)
                statuses.append(_post(url, {"text": message}))
        except (urllib.error.URLError, TimeoutError) as err:  # HTTPError is a URLError
            log.error("%s: cliq delivery failed: %s", what, err)
            # Counted, so UniDashNotificationsFailing can say so: a wrong token
            # or a revoked webhook used to mean alerts silently went nowhere.
            obs.NOTIFY_FAILURES.labels(reason=_failure_reason(err)).inc()
            failed.append(err)
    if failed and not statuses:
        raise failed[-1]
    return {"delivered": True, "status": statuses[0], "channels": len(statuses), "failed": len(failed)}


def _post(url: str, payload: dict[str, Any]) -> int:
    """Blocking POST, kept in one place so the endpoint stays readable."""
    request = urllib.request.Request(  # noqa: S310 - UNIDASH_CLIQ_WEBHOOK_URL, an https URL we set
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:  # noqa: S310 - UNIDASH_CLIQ_WEBHOOK_URL, an https URL we set
        return response.status


def post_note(text: str) -> Optional[threading.Thread]:
    """A one-line message to the channel, sent in the background.

    For what the dashboard itself has to say - "mihir acknowledged HighMemory
    on vx-db: looking at it" - rather than what Alertmanager relays. Same
    webhook, same bot identity, same failure counter as an alert, so
    UniDashNotificationsFailing covers these too. Never blocks the caller:
    the thread is returned only so a test can wait for it.
    """
    urls = channel_urls("notes")
    if DRY_RUN or not urls:
        log.warning("cliq note (not sent: %s): %s", "dry run" if DRY_RUN else "no URL configured", text)
        return None

    def send() -> None:
        for url in urls:
            try:
                _post(url, {"text": text, "bot": _bot()})
            except (urllib.error.URLError, TimeoutError) as err:  # HTTPError is a URLError
                log.error("cliq note failed: %s", err)
                obs.NOTIFY_FAILURES.labels(reason=_failure_reason(err)).inc()
            except Exception:
                log.exception("cliq note failed")

    thread = threading.Thread(target=send, name="unidash-cliq-note", daemon=True)
    thread.start()
    return thread


@router.post("/api/notify/cliq", status_code=status.HTTP_202_ACCEPTED)
async def notify_cliq(
    group: AlertGroup, request: Request, authorization: Optional[str] = Header(default=None)
):
    """Receive an Alertmanager group and post it to Zoho Cliq."""
    _require_token(request, authorization)

    message = format_message(group)
    card = build_card(group)
    urls = channel_urls(*group_topics(group))

    if DRY_RUN or not urls:
        # Dry run is how you test the pipeline end to end before a real channel
        # exists: fire a rule, watch the message appear in the backend log.
        log.warning("cliq notification (not sent: %s)\n%s", "dry run" if DRY_RUN else "no URL configured", message)
        return {"delivered": False, "reason": "dry-run" if DRY_RUN else "no-url", "message": message, "card": card}

    try:
        sent = await run_in_threadpool(deliver, card, message, "alert", urls)
    except (urllib.error.URLError, TimeoutError) as err:  # HTTPError is a URLError
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Cliq delivery failed: {err}"
        ) from err
    code = sent["status"]

    log.info("cliq notification delivered (%s): %s", code, group.groupLabels)
    return {"delivered": True, "status": code}
