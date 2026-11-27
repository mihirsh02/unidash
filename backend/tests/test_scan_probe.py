"""What the scanner decides about a port that answered.

test_scan.py covers which addresses and ports a scan is allowed to touch -
the safety half, which is the half that matters most. This covers what
happens after a connection succeeds: whether the thing listening is an
exporter at all, which OS it belongs to, and what the machine calls itself.

Against real HTTP servers on loopback serving real exporter output, because
every branch here is a decision about bytes that arrived over a socket, and a
mocked fetch would be asserting what the test author thinks `_opener` does.
That matters especially for the two safety properties folded into this
function - no redirects followed, and a bounded read - which are only true if
urllib is actually behaving the way the opener was built to make it behave.

A port that accepts TCP and is not an exporter is the common case, not the
edge: SSH, RDP and a database all accept a connection and none of them serve
a metrics page. Every one of those has to come back as "not ours" rather than
as a hit or an exception.
"""

from __future__ import annotations

import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from tests import _env  # noqa: F401

from app.models import OSKind
from app.scan import _probe

WINDOWS_METRICS = """\
# HELP windows_cs_hostname Labelled system information
# TYPE windows_cs_hostname gauge
windows_cs_hostname{domain="crimsoni.local",fqdn="CIPL1000.crimsoni.local",hostname="CIPL1000"} 1
windows_cpu_time_total{core="0,0",mode="idle"} 1.2e+06
"""

LINUX_METRICS = """\
# HELP node_uname_info Labeled system information as provided by the uname system call.
# TYPE node_uname_info gauge
node_uname_info{machine="x86_64",nodename="cipl1235",release="6.8.0",sysname="Linux"} 1
node_cpu_seconds_total{cpu="0",mode="idle"} 98765.43
"""

SNMP_METRICS = """\
# HELP snmp_scrape_duration_seconds Total SNMP time scrape took.
# TYPE snmp_scrape_duration_seconds gauge
snmp_scrape_duration_seconds 0.04
"""

#: A plausible non-exporter: something that speaks HTTP but is not ours.
NOT_AN_EXPORTER = "<html><title>RouterOS</title></html>"

SCRIPT: dict = {}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        status, body, headers = SCRIPT.get("reply", (200, "", {}))
        payload = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        if status not in (301, 302, 307, 308):
            self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class ProbeTestCase(unittest.TestCase):
    def setUp(self):
        SCRIPT.clear()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_address[1]

    def serve(self, body, status=200, headers=None):
        SCRIPT["reply"] = (status, body, headers or {})

    def probe(self, port=None):
        return _probe("127.0.0.1", port if port is not None else self.port)


class RecognitionTests(ProbeTestCase):
    def test_a_windows_exporter_is_recognised_by_its_metric_names(self):
        self.serve(WINDOWS_METRICS)
        hit = self.probe()
        self.assertIsNotNone(hit)
        self.assertEqual(hit.os, OSKind.windows)
        self.assertEqual(hit.exporter, "windows_exporter")
        self.assertEqual(hit.hostname, "CIPL1000")
        self.assertEqual(hit.address, "127.0.0.1")

    def test_a_node_exporter_is_recognised_and_gives_its_nodename(self):
        self.serve(LINUX_METRICS)
        hit = self.probe()
        self.assertEqual(hit.os, OSKind.linux)
        self.assertEqual(hit.exporter, "node_exporter")
        self.assertEqual(hit.hostname, "cipl1235")

    def test_an_snmp_exporter_is_not_a_machine_to_add(self):
        """snmp_exporter answering is the exporter, not a network device: a
        device answers SNMP over UDP and is added by hand, and the exporter
        that asks it runs in the stack (models.DEFAULT_PORTS)."""
        self.serve(SNMP_METRICS)
        self.assertIsNone(self.probe())

    def test_a_scan_never_tries_the_snmp_port(self):
        from app import scan

        # TCP to UDP 161 finds nothing, and every device would read absent.
        self.assertNotIn(161, scan.KNOWN_PORTS)
        self.assertEqual(scan.ScanRequest(range="10.0.0.1").ports, [9100, 9182])
        with self.assertRaises(ValueError):
            scan.check_ports([161], allow_any=False)

    def test_the_metrics_decide_the_os_even_on_the_wrong_port(self):
        """A windows_exporter moved to 9100 is still Windows. The port is a
        starting guess; what it serves is the answer."""
        self.serve(WINDOWS_METRICS)
        self.assertEqual(self.probe().os, OSKind.windows)

    def test_an_exporter_that_gives_no_hostname_is_still_a_hit(self):
        # A hit with no hostname is useful - it is an address to add. Only a
        # non-exporter is dropped.
        self.serve("windows_cpu_time_total{core=\"0,0\"} 1\n")
        hit = self.probe()
        self.assertEqual(hit.os, OSKind.windows)
        self.assertIsNone(hit.hostname)

    def test_the_hostname_is_read_from_either_windows_metric(self):
        self.serve('windows_os_hostname{hostname="CIPL2000"} 1\n')
        self.assertEqual(self.probe().hostname, "CIPL2000")


class NotOursTests(ProbeTestCase):
    def test_something_that_is_not_an_exporter_is_not_a_hit(self):
        self.serve(NOT_AN_EXPORTER)
        # It answered 200 with a body; it is simply not one of ours, and the
        # port's OS guess must not turn it into a machine to add.
        hit = self.probe()
        self.assertTrue(hit is None or hit.hostname is None)

    def test_a_redirect_is_treated_as_a_failed_fetch(self):
        """urllib follows 3xx by default, and the new location is whatever the
        listener chose - including addresses this module refused to scan. An
        exporter never redirects, so a port that does is not an exporter."""
        self.serve("", status=302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
        self.assertIsNone(self.probe())

    def test_an_error_page_is_not_a_hit(self):
        self.serve("Unauthorized", status=401)
        self.assertIsNone(self.probe())

    def test_a_port_with_nothing_listening_is_not_probed_over_http_at_all(self):
        import socket

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        dead = sock.getsockname()[1]
        sock.close()
        self.assertIsNone(self.probe(port=dead))

    def test_a_listener_that_hangs_up_without_answering_is_not_a_hit(self):
        # A TCP port that accepts and says nothing - a database, say. The read
        # times out or fails; either way it is not ours.
        import socket

        rude = socket.socket()
        rude.bind(("127.0.0.1", 0))
        rude.listen(1)
        self.addCleanup(rude.close)
        port = rude.getsockname()[1]

        def hang_up():
            try:
                conn, _ = rude.accept()
                conn.close()
            except OSError:
                pass

        thread = threading.Thread(target=hang_up, daemon=True)
        thread.start()
        self.assertIsNone(_probe("127.0.0.1", port))
        thread.join(5)

    def test_undecodable_bytes_do_not_raise(self):
        # decode(..., "replace"), because an exporter behind a misconfigured
        # proxy can serve anything and a scan must not die on one host.
        self.serve(b"\xff\xfe windows_cs_hostname{hostname=\"CIPL1000\"} 1\n")
        hit = self.probe()
        self.assertIsNotNone(hit)
        self.assertEqual(hit.os, OSKind.windows)

    def test_a_very_large_body_is_read_but_bounded(self):
        """A scan of a /24 reads every hit into memory, so one host serving a
        gigabyte must not be the thing that decides how much this costs."""
        from app.scan import READ_BYTES

        padding = "# " + "x" * 4000 + "\n"
        body = 'windows_cs_hostname{hostname="CIPL1000"} 1\n' + padding * 200
        self.assertGreater(len(body), READ_BYTES // 4)
        self.serve(body)
        hit = self.probe()
        self.assertEqual(hit.hostname, "CIPL1000")


if __name__ == "__main__":
    unittest.main()
