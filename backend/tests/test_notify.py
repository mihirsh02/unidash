"""The Alertmanager -> Cliq bridge: what the channel is told, and when.

This endpoint had no tests, which for a notification path is the worst place
to have none: nothing about a message that never arrives, or arrives wrong,
shows up anywhere else. Prometheus still holds the alert, the dashboard still
shows it, and the only symptom is that the phone stayed quiet.

Two things are checked here. The message, because it is the whole product of
this module - a person reading a phone notification has to be able to tell
what broke, where, and whether it is still broken. And the failure behaviour,
because delivery is best-effort by design: an unreachable Cliq must become a
502 and a log line, never an exception that Alertmanager would retry into a
storm.

No network. `_post` is replaced, which is the only boundary this module has.
"""

from __future__ import annotations

import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from unittest import mock

from fastapi.testclient import TestClient

from tests import _env

from app import ratelimit
from app.main import app
from app.notify import MAX_LISTED, RESOLVED_DOT, SEVERITY_DOT, Alert, AlertGroup, _age, build_card, format_message


def group(**fields) -> AlertGroup:
    """An Alertmanager group with sensible defaults for what is not named."""
    fields.setdefault("status", "firing")
    fields.setdefault("groupLabels", {"alertname": "HostDown"})
    return AlertGroup(**fields)


def alert(host="mihir", summary="mihir stopped answering", **fields) -> Alert:
    labels = {"server_name": host, **fields.pop("labels", {})}
    return Alert(labels=labels, annotations={"summary": summary}, **fields)


def ago(**delta) -> str:
    """An RFC3339 start time that far in the past, Alertmanager's spelling."""
    return (datetime.now(timezone.utc) - timedelta(**delta)).isoformat().replace("+00:00", "Z")


class AgeTests(unittest.TestCase):
    """The "for 12m" is the part that says whether it is still worth getting up."""

    def test_no_start_time_reads_as_no_age(self):
        self.assertEqual(_age(None), "")
        self.assertEqual(_age(""), "")

    def test_an_unparseable_start_time_is_dropped_not_raised(self):
        # Alertmanager would not send this, but the endpoint is reachable by
        # anything holding the token, and a bad date must not cost the alert.
        self.assertEqual(_age("whenever"), "")

    def test_under_a_minute_does_not_read_as_zero(self):
        self.assertEqual(_age(ago(seconds=5)), "for <1m")

    def test_minutes(self):
        self.assertEqual(_age(ago(minutes=12, seconds=30)), "for 12m")

    def test_hours_keep_the_minutes(self):
        self.assertEqual(_age(ago(hours=2, minutes=5)), "for 2h 5m")

    def test_the_zulu_suffix_is_accepted(self):
        # Alertmanager writes a trailing Z, which this normalises rather than
        # depending on the interpreter's fromisoformat being recent enough.
        self.assertNotEqual(_age("2020-01-01T00:00:00Z"), "")


class MessageTests(unittest.TestCase):
    def test_a_firing_alert_names_the_host_and_what_broke(self):
        text = format_message(group(alerts=[alert()]))
        self.assertIn("FIRING", text)
        self.assertIn("HostDown", text)
        self.assertIn("mihir", text)
        self.assertIn("mihir stopped answering", text)

    def test_a_resolved_group_reads_as_resolved_and_drops_the_age(self):
        # An age on a resolved alert would say "still broken for 2h".
        text = format_message(
            group(status="resolved", alerts=[alert(startsAt=ago(hours=2))])
        )
        self.assertIn("RESOLVED", text)
        self.assertNotIn("for 2h", text)

    def test_severity_and_count_ride_in_the_heading(self):
        text = format_message(
            group(commonLabels={"severity": "critical"}, alerts=[alert("a"), alert("b")])
        )
        head = text.splitlines()[0]
        self.assertIn("(critical)", head)
        self.assertIn("2 alerts", head)

    def test_a_single_alert_is_not_counted_in_the_heading(self):
        self.assertNotIn("1 alerts", format_message(group(alerts=[alert()])))

    def test_a_large_group_is_summarised_rather_than_dumped(self):
        """A rack losing power is one alert per host; the channel gets a
        handful and a count, not a wall of text."""
        alerts = [alert(f"host{i}") for i in range(MAX_LISTED + 4)]
        lines = format_message(group(alerts=alerts)).splitlines()
        self.assertEqual(len(lines), 1 + MAX_LISTED + 1)
        self.assertIn("4 more", lines[-1])

    def test_the_host_falls_back_through_instance_then_to_unknown(self):
        from_instance = format_message(
            group(alerts=[Alert(labels={"instance": "10.0.0.9:9182"})])
        )
        self.assertIn("10.0.0.9:9182", from_instance)

        from_common = format_message(
            group(commonLabels={"instance": "10.0.0.7:9182"}, alerts=[Alert()])
        )
        self.assertIn("10.0.0.7:9182", from_common)

        self.assertIn("unknown host", format_message(group(alerts=[Alert()])))

    def test_the_summary_falls_back_to_the_description_then_the_alert_name(self):
        described = format_message(
            group(alerts=[Alert(annotations={"description": "disk 97% full"})])
        )
        self.assertIn("disk 97% full", described)
        self.assertIn("HostDown", format_message(group(alerts=[Alert()])))

    def test_the_alert_name_can_come_from_the_common_labels(self):
        text = format_message(
            AlertGroup(commonLabels={"alertname": "DiskFull"}, alerts=[Alert()])
        )
        self.assertIn("DiskFull", text)

    def test_a_group_with_no_name_at_all_still_renders(self):
        self.assertIn("alert", format_message(AlertGroup(alerts=[Alert()])))

    def test_extra_alertmanager_fields_are_ignored_not_rejected(self):
        # The payload is version 4 today and will grow; an unknown key must
        # not turn a real alert into a 422.
        parsed = AlertGroup(
            **{"status": "firing", "alerts": [{"status": "firing", "fingerprint": "abc"}],
               "truncatedAlerts": 0}
        )
        self.assertEqual(len(parsed.alerts), 1)


AM = "https://unidash.example/alertmanager/"


def memory(name, sid, value, starts="2026-09-25T10:00:00Z", **extra):
    return Alert(
        labels={"alertname": "HighMemoryWindows", "severity": "warning", "server_name": name, "server_id": sid},
        annotations={"title": "High memory", "summary": f"{name} memory at {value}",
                     "description": "Above the 80% limit for 5 minutes.", "value": value, "threshold": "80%"},
        startsAt=starts, **extra,
    )


def labels_of(card):
    slide = next(s for s in card["slides"] if s["type"] == "label")
    return {k: v for pair in slide["data"] for k, v in pair.items()}


class CardTests(unittest.TestCase):
    """build_card: what the Cliq card says, one alert and a group."""

    def test_one_alert_is_a_titled_card_with_labelled_facts_and_two_buttons(self):
        card = build_card(group(groupLabels={"alertname": "HighMemoryWindows"},
                                commonLabels={"severity": "warning"}, externalURL=AM,
                                alerts=[memory("mihir", "s1", "97%")]))
        self.assertEqual(card["card"]["title"], f"{SEVERITY_DOT['warning']} mihir memory at 97% \u00b7 warning")
        self.assertEqual(card["text"], "Above the 80% limit for 5 minutes.")
        facts = labels_of(card)
        self.assertEqual(facts["Server"], "mihir")
        self.assertEqual(facts["Reading"], "*97%*")
        self.assertEqual(facts["Limit"], "80%")
        self.assertIn("Firing for", facts)
        self.assertEqual([b["label"] for b in card["buttons"]], ["Open mihir", "All alerts"])
        self.assertEqual(card["buttons"][0]["action"]["data"]["web"], "https://unidash.example/#/server/s1")
        self.assertEqual(card["buttons"][1]["action"]["data"]["web"], "https://unidash.example/")

    def test_one_alert_names_the_address_and_domain_from_the_inventory(self):
        with mock.patch("app.notify._inventory", return_value={"Address": "172.23.4.91:9182", "Domain": "Lab"}):
            card = build_card(group(commonLabels={"severity": "critical"}, alerts=[memory("anish", "s9", "97%")]))
        facts = labels_of(card)
        self.assertEqual(facts["Address"], "172.23.4.91:9182")
        self.assertEqual(facts["Domain"], "Lab")
        # In the order a reader wants them: which machine, where, then the reading.
        slide = next(s for s in card["slides"] if s["type"] == "label")
        self.assertEqual([next(iter(f)) for f in slide["data"]][:2], ["Server", "Address"])

    def test_the_address_is_the_one_reported_most_recently_alone(self):
        """One address, as on the dashboard: where the machine is, or was
        last. No "+1 more", which made the value too wide for half the grid."""
        from types import SimpleNamespace
        row = SimpleNamespace(addresses=["172.23.4.91", "192.168.1.2"], port=9182, domain=None,
                              address_seen={"172.23.4.91": datetime(2026, 9, 1, tzinfo=timezone.utc),
                                            "192.168.1.2": datetime(2026, 9, 25, tzinfo=timezone.utc)},
                              targets=["172.23.4.91:9182", "192.168.1.2:9182"])
        with mock.patch("app.api.deps.store") as store:
            store.get.return_value = row
            card = build_card(group(alerts=[memory("mihir", "s1", "97%")]))
        self.assertEqual(labels_of(card)["Address"], "192.168.1.2:9182")

    def test_an_inventory_that_cannot_answer_leaves_the_card_without_those_fields(self):
        with mock.patch("app.api.deps.store") as store:
            store.get.side_effect = RuntimeError("database down")
            card = build_card(group(alerts=[memory("anish", "s9", "97%")]))
        self.assertNotIn("Address", labels_of(card))

    def test_a_group_is_a_field_per_host_with_the_reading_beside_its_dot(self):
        card = build_card(group(groupLabels={"alertname": "HighMemoryWindows"},
                                commonLabels={"severity": "warning"}, externalURL=AM,
                                commonAnnotations={"threshold": "80%"},
                                alerts=[memory("mihir", "s1", "97%"), memory("web-02", "s2", "84%")]))
        self.assertEqual(card["card"]["title"], f"{SEVERITY_DOT['warning']} High memory on 2 servers \u00b7 warning")
        self.assertEqual(card["text"], "2 servers: mihir and web-02 \u00b7 limit 80%")
        # No table anywhere: Cliq stretches a card holding one to the chat's width.
        self.assertNotIn("table", [s["type"] for s in card["slides"]])
        facts = labels_of(card)
        self.assertTrue(facts["mihir"].startswith(f"{SEVERITY_DOT['warning']} *97%*"))
        self.assertTrue(facts["web-02"].startswith(f"{SEVERITY_DOT['warning']} *84%*"))
        self.assertEqual([b["label"] for b in card["buttons"]], ["Open in UniDash"])

    def test_a_group_without_readings_is_a_bullet_per_host(self):
        down = [Alert(labels={"alertname": "ServerDown", "server_name": n}, annotations={"title": "Server unreachable"})
                for n in ("anish", "vaishnavi")]
        card = build_card(group(groupLabels={"alertname": "ServerDown"}, commonLabels={"severity": "critical"},
                                alerts=down))
        self.assertEqual(card["text"], "2 servers: anish and vaishnavi")
        bullets = next(s for s in card["slides"] if s["type"] == "list")
        self.assertEqual(bullets["data"], ["*anish*", "*vaishnavi*"])

    def test_a_large_group_lists_the_rest_after_the_first_eight(self):
        alerts = [memory(f"web-{i:02}", f"s{i}", "90%") for i in range(MAX_LISTED + 3)]
        card = build_card(group(commonLabels={"severity": "warning"}, alerts=alerts))
        self.assertEqual(len(labels_of(card)), MAX_LISTED)
        self.assertIn("and 8 more", card["text"])
        rest = [s for s in card["slides"] if s["type"] == "list"][-1]
        self.assertEqual(rest["title"], "And 3 more")
        self.assertEqual(len(rest["data"]), 3)

    def test_resolved_says_how_long_it_lasted_with_a_check(self):
        card = build_card(group(status="resolved", groupLabels={"alertname": "HighMemoryWindows"},
                                alerts=[memory("mihir", "s1", "97%", status="resolved",
                                               endsAt="2026-09-25T11:47:00Z")]))
        self.assertTrue(card["card"]["title"].startswith(f"{RESOLVED_DOT} Resolved: mihir memory at 97%"))
        self.assertEqual(card["text"], "*Back to normal* after 1h 47m.")
        facts = labels_of(card)
        self.assertEqual(facts["Lasted"], "1h 47m")
        self.assertEqual(facts["Last reading"], "*97%*")

    def test_a_rule_without_a_reading_has_no_reading_or_limit(self):
        down = Alert(labels={"alertname": "ServerDown", "server_name": "anish", "server_id": "s9"},
                     annotations={"title": "Server unreachable", "summary": "anish is unreachable",
                                  "description": "Prometheus cannot scrape anish at any of its addresses."})
        facts = labels_of(build_card(group(commonLabels={"severity": "critical"}, alerts=[down])))
        self.assertEqual(set(facts), {"Server"})

    def test_a_stack_alert_with_no_server_links_to_the_dashboard_only(self):
        stack = Alert(labels={"alertname": "BackupStale", "job": "unidash_api"},
                      annotations={"summary": "No successful backup in over 26 hours"})
        card = build_card(group(commonLabels={"severity": "critical"}, externalURL=AM, alerts=[stack]))
        self.assertEqual([b["label"] for b in card["buttons"]], ["Open UniDash"])

    def test_without_an_alertmanager_address_there_are_no_buttons(self):
        card = build_card(group(alerts=[memory("mihir", "s1", "97%")]))
        self.assertNotIn("buttons", card)

    def test_a_rule_without_a_title_is_named_from_the_rule(self):
        alerts = [Alert(labels={"alertname": "SystemdUnitFailed", "server_name": n}) for n in ("a", "b")]
        card = build_card(group(groupLabels={"alertname": "SystemdUnitFailed"}, alerts=alerts))
        self.assertIn("Systemd Unit Failed on 2 servers", card["card"]["title"])


PAYLOAD = {
    "status": "firing",
    "groupLabels": {"alertname": "HostDown"},
    "commonLabels": {"severity": "critical"},
    "alerts": [{"status": "firing", "labels": {"server_name": "mihir"},
                "annotations": {"summary": "mihir stopped answering"}}],
}


class EndpointTests(unittest.TestCase):
    """Over HTTP, because the token gate and the 502 are both wiring."""

    def setUp(self):
        ratelimit.reset()
        self.client = TestClient(app, base_url="http://testserver")

    def post(self, token=_env.WEBHOOK_TOKEN, payload=None):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        return self.client.post("/api/notify/cliq", json=payload or PAYLOAD, headers=headers)

    def test_a_configured_url_is_posted_to_with_the_card(self):
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", False), \
             mock.patch("app.notify._post", return_value=204) as post:
            response = self.post()
        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.json(), {"delivered": True, "status": 204})
        url, body = post.call_args.args
        self.assertEqual(url, "https://cliq.example/hook")
        # A Cliq message, not Alertmanager's schema: translating that is the
        # entire reason this endpoint exists rather than a receiver in
        # alertmanager.yml.
        self.assertEqual(body["card"]["theme"], "modern-inline")
        self.assertIn("mihir stopped answering", body["card"]["title"])
        self.assertEqual(post.call_count, 1)

    def test_a_card_cliq_refuses_goes_again_as_plain_text(self):
        """A 400 is the card's shape, not the channel: the alert must still arrive."""
        refused = urllib.error.HTTPError("https://cliq.example/hook", 400, "Bad Request", {}, None)
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", False), \
             mock.patch("app.notify._post", side_effect=[refused, 204]) as post:
            response = self.post()
        self.assertEqual(response.status_code, 202)
        self.assertEqual(post.call_count, 2)
        _, plain = post.call_args_list[1].args
        self.assertEqual(list(plain), ["text"])
        self.assertIn("mihir stopped answering", plain["text"])

    def test_any_other_refusal_is_not_retried_as_text(self):
        """A 403 or 404 is the webhook itself; plain text would fail the same way."""
        gone = urllib.error.HTTPError("https://cliq.example/hook", 404, "Not Found", {}, None)
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", False), \
             mock.patch("app.notify._post", side_effect=gone) as post:
            self.assertEqual(self.post().status_code, 502)
        self.assertEqual(post.call_count, 1)

    def test_a_dry_run_renders_the_message_and_sends_nothing(self):
        """How the pipeline is tested end to end before a channel exists."""
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", True), \
             mock.patch("app.notify._post") as post:
            response = self.post()
        post.assert_not_called()
        body = response.json()
        self.assertEqual(body["reason"], "dry-run")
        self.assertFalse(body["delivered"])
        self.assertIn("mihir stopped answering", body["message"])
        self.assertIn("card", body)

    def test_no_url_configured_is_reported_rather_than_failing(self):
        with mock.patch("app.notify.CLIQ_URL", ""), \
             mock.patch("app.notify.DRY_RUN", False):
            body = self.post().json()
        self.assertEqual(body["reason"], "no-url")
        self.assertFalse(body["delivered"])

    def test_an_unreachable_cliq_is_a_502_and_not_an_exception(self):
        """Alertmanager retries on its own schedule; an exception here would
        become a retry storm, and the alert is not lost either way."""
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", False), \
             mock.patch("app.notify._post", side_effect=urllib.error.URLError("no route")):
            response = self.post()
        self.assertEqual(response.status_code, 502)
        self.assertIn("Cliq delivery failed", response.json()["detail"])

    def test_a_timeout_is_a_502_too(self):
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", False), \
             mock.patch("app.notify._post", side_effect=TimeoutError("timed out")):
            self.assertEqual(self.post().status_code, 502)

    def test_an_http_error_from_cliq_is_a_502_not_a_500(self):
        # HTTPError is a URLError, which is what the handler names; this is the
        # case where Cliq answered and refused.
        failure = urllib.error.HTTPError(
            "https://cliq.example/hook", 403, "Forbidden", {}, None
        )
        with mock.patch("app.notify.CLIQ_URL", "https://cliq.example/hook"), \
             mock.patch("app.notify.DRY_RUN", False), \
             mock.patch("app.notify._post", side_effect=failure):
            self.assertEqual(self.post().status_code, 502)

    def test_no_token_is_refused(self):
        self.assertEqual(self.post(token=None).status_code, 401)

    def test_a_wrong_token_is_refused_without_sending_anything(self):
        with mock.patch("app.notify._post") as post:
            self.assertEqual(self.post(token="wrong").status_code, 401)
        post.assert_not_called()

    def test_an_unset_webhook_token_refuses_rather_than_admitting_everyone(self):
        # A deployment that forgot the variable must not leave the channel
        # open to anything that can reach the port.
        with mock.patch("app.notify.WEBHOOK_TOKEN", ""):
            self.assertEqual(self.post().status_code, 503)


if __name__ == "__main__":
    unittest.main()


class AvatarTests(unittest.TestCase):
    """The picture beside UniDash's messages: bundled, overridable, never in the way."""

    def test_every_card_carries_the_bundled_picture(self):
        import base64

        from app import notify

        card = build_card(group(alerts=[memory("mihir", "s1", "97%")]))
        self.assertEqual(card["bot"]["name"], "UniDash")
        image = card["bot"]["image"]
        self.assertTrue(image.startswith("data:image/png;base64,"))
        png = base64.b64decode(image.split(",", 1)[1])
        self.assertEqual(png[:8], bytes.fromhex("89504e470d0a1a0a"))
        self.assertEqual(png, notify.AVATAR_FILE.read_bytes())

    def test_the_setting_overrides_it_or_turns_it_off(self):
        from app import notify

        with mock.patch.dict("os.environ", {"UNIDASH_CLIQ_BOT_IMAGE": "https://cliq.example/avatar.png"}):
            self.assertEqual(notify._bot_image(), "https://cliq.example/avatar.png")
        with mock.patch.dict("os.environ", {"UNIDASH_CLIQ_BOT_IMAGE": "off"}):
            self.assertIsNone(notify._bot_image())
        # Anything that is not https is not an image Cliq can fetch: the bundled one stands.
        with mock.patch.dict("os.environ", {"UNIDASH_CLIQ_BOT_IMAGE": "http://10.0.0.1/a.png"}):
            self.assertTrue(notify._bot_image().startswith("data:image/png"))

    def test_a_missing_file_sends_no_picture_rather_than_no_alert(self):
        from pathlib import Path

        from app import notify

        with mock.patch.object(notify, "AVATAR_FILE", Path("/nonexistent/avatar.png")), mock.patch.dict("os.environ", {"UNIDASH_CLIQ_BOT_IMAGE": ""}):
            self.assertIsNone(notify._bot_image())
        with mock.patch.object(notify, "BOT_IMAGE", None):
            self.assertEqual(notify._bot(), {"name": "UniDash"})
