"""The container copies of the Prometheus and Alertmanager configs must not drift.

deploy/compose/ carries a copy of each because neither program can substitute a
hostname from the environment, and the container stack reaches its neighbours
by service name where the Windows install uses 127.0.0.1. Two copies of a
config is exactly how one gets a rule the other does not, so this pins them:
apply the known substitutions to the canonical file and the compose copy must
come out identical, comment for comment.

Pure file comparison - no database, no Prometheus - so it runs anywhere the
suite does; the one script it runs (web-status.sh) is skipped where there is
no POSIX shell.
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from tests import _env  # noqa: F401

ROOT = Path(__file__).resolve().parents[2]

#: The one substitution in the Alertmanager copy. The replacement carries a
#: `gitleaks:allow` marker because gitleaks reads `api:8000/...` as a
#: `key:secret` pair, and CI's secret detection fails the pipeline on it.
OLD_RELAY = "'http://127.0.0.1:8000/api/notify/cliq'"
NEW_RELAY = "'http://api:8000/api/notify/cliq'  # gitleaks:allow - a service URL, not a key"


def _lines(path: Path) -> list[str]:
    """The file without its leading comment block: the copies carry a header
    saying they are copies, and that header is the one thing meant to differ."""
    out = []
    body = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not body and (line.startswith("#") or not line.strip()):
            continue
        body = True
        out.append(line.rstrip())
    return out


class DroppedSeriesTests(unittest.TestCase):
    """The service states and start modes dropped at ingestion are ones no
    query reads. A panel that starts asking for `stopped` would otherwise
    get nothing, silently, on every host scraped after the drop."""

    DROPPED = {
        ("windows_service_state", "state"): {"stopped", "start pending", "stop pending", "continue pending",
                                             "pause pending", "paused", "unknown"},
        ("windows_service_start_mode", "start_mode"): {"boot", "system", "manual", "disabled"},
        ("node_systemd_unit_state", "state"): {"activating", "deactivating", "inactive"},
    }

    def test_the_drop_rules_are_in_the_config(self):
        text = (ROOT / "prometheus" / "prometheus.yml").read_text(encoding="utf-8")
        for (metric, _label), values in self.DROPPED.items():
            self.assertIn(f"{metric};(", text)
            for value in values:
                self.assertIn(value, text)

    def test_no_query_asks_for_a_dropped_value(self):
        import re

        sources = [ROOT / "prometheus" / "alert.rules.yml",
                   *sorted((ROOT / "src" / "metrics").glob("*.js")), *sorted((ROOT / "src" / "lib").glob("*.js"))]
        for path in sources:
            text = path.read_text(encoding="utf-8")
            for (metric, label), values in self.DROPPED.items():
                for m in re.finditer(re.escape(metric), text):
                    near = text[m.start():m.start() + 200]
                    for value in values:
                        for pattern in (f'{label}="{value}"', f"{label}: '{value}'", f'{label}: "{value}"'):
                            self.assertNotIn(pattern, near, f"{path.name} asks {metric} for {value}")


class PrometheusCopyTests(unittest.TestCase):
    def test_the_compose_prometheus_config_is_the_canonical_one_with_container_paths(self):
        canonical = _lines(ROOT / "prometheus" / "prometheus.yml")
        expected = [
            line.replace("targets: ['127.0.0.1:9093']", "targets: ['alertmanager:9093']")
            .replace("targets: ['127.0.0.1:8000']", "targets: ['api:8000']")
            .replace("targets: ['127.0.0.1:8081']", "targets: ['web:8081']")
            .replace("- alert.rules.yml", "- /etc/prometheus/alert.rules.yml")
            # The file_sd directory, whichever document in it a job reads.
            .replace("- targets/", "- /etc/prometheus/targets/")
            .replace("127.0.0.1:9116", "snmp-exporter:9116")
            .replace("targets: ['127.0.0.1:9465']", "targets: ['events:9465']")
            for line in canonical
        ]
        actual = _lines(ROOT / "deploy" / "compose" / "prometheus.yml")
        self.assertEqual(actual, expected)

    def test_the_fleet_jobs_read_servers_json_and_only_the_db_job_reads_databases_json(self):
        """The targets directory holds two documents. A fleet job that globbed
        it would scrape every database exporter as a machine - one that never
        reports a CPU and reads as half-down on the Targets panel."""
        for path in (ROOT / "prometheus" / "prometheus.yml", ROOT / "deploy" / "compose" / "prometheus.yml"):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("targets/*.json", text, path)
            jobs = dict(re.findall(r"- job_name: (\w+)\n(.*?)(?=\n  - job_name: |\Z)", text, re.S))
            # The documents each job reads - its `files` entries, not the prose
            # around them, which names both.
            files = {job: [f.rsplit("/", 1)[-1] for f in re.findall(r"^\s+- (\S*targets/\S+)$", body, re.M)]
                     for job, body in jobs.items()}
            self.assertEqual(files["unidash"], ["servers.json"], path)
            self.assertNotIn("unidash_process", jobs, "unidash-agent serves processes on the fleet port")
            self.assertEqual(files["unidash_db"], ["databases.json"], path)

    def test_the_substitutions_actually_happened(self):
        """Guards the test above against a copy that is simply the original.

        The body, not the whole file: the copy's header comment names what it
        replaced, and that mention is not a leftover."""
        text = "\n".join(_lines(ROOT / "deploy" / "compose" / "prometheus.yml"))
        self.assertIn("alertmanager:9093", text)
        self.assertIn("/etc/prometheus/targets/servers.json", text)
        self.assertIn("/etc/prometheus/targets/databases.json", text)
        self.assertIn("'snmp-exporter:9116'", text)
        self.assertIn("'events:9465'", text)
        self.assertNotIn("127.0.0.1:9465", text)
        self.assertNotIn("127.0.0.1:9093", text)
        self.assertNotIn("127.0.0.1:9116", text)


class AlertmanagerCopyTests(unittest.TestCase):
    def test_the_compose_alertmanager_config_is_the_canonical_one_pointed_at_the_api_service(self):
        canonical = _lines(ROOT / "prometheus" / "alertmanager.yml")
        expected = [
            line.replace(OLD_RELAY, NEW_RELAY)  # gitleaks:allow
            for line in canonical
        ]
        actual = _lines(ROOT / "deploy" / "compose" / "alertmanager.yml")
        self.assertEqual(actual, expected)

    def test_the_substitution_actually_happened(self):
        text = "\n".join(_lines(ROOT / "deploy" / "compose" / "alertmanager.yml"))
        self.assertIn("http://api:8000/api/notify/cliq", text)  # gitleaks:allow
        self.assertNotIn("127.0.0.1:8000", text)


class NginxCopyTests(unittest.TestCase):
    """Looser: the nginx copy drops the sandbox blocks and changes the log
    target, so it is not a substitution of the original. What is pinned is that
    every security decision the original makes is still made."""

    def test_every_gate_and_header_survives(self):
        text = (ROOT / "deploy" / "compose" / "nginx.conf").read_text(encoding="utf-8")
        for must in (
            "auth_request /__auth_admin;",
            "limit_except GET HEAD { deny all; }",
            "proxy_set_header X-Forwarded-For $remote_addr;",
            'add_header Content-Security-Policy "default-src \'self\'; script-src \'self\';',
            "client_max_body_size 256k;",
            "gzip_static on;",
            "map \"$request_method$uri\" $loggable",
        ):
            self.assertIn(must, text, must)
        # And what the container copy adds: TLS on 443, a redirect on 80, and
        # the address allowlist in front of both.
        for must in (
            "listen 443 ssl;",
            "ssl_protocols TLSv1.2 TLSv1.3;",
            # One URL: both ports send every other name to the canonical one.
            "return 301 https://$unidash_target$request_uri;",
            "if ($host != $unidash_target) {",
            "include /run/unidash/unidash-hosts.map;",
        ):
            self.assertIn(must, text, must)
        self.assertNotIn("https://$host", text, "a redirect must not echo the requested name")
        self.assertEqual(text.count("include /run/unidash/unidash-allow.conf;"), 2,
                         "both server blocks must include the allowlist")
        self.assertEqual(text.count("$unidash_target$request_uri"), 2,
                         "both server blocks must redirect to a listed name")
        # The one thing that must NOT be there: $proxy_add_x_forwarded_for
        # lets a client spoof its address.
        self.assertNotIn("proxy_add_x_forwarded_for", text)
        self.assertNotIn("127.0.0.1:8000", text)

    def test_the_prometheus_admin_api_is_refused_to_every_browser(self):
        """Prometheus runs with --web.enable-admin-api for the backup's snapshot;
        no session, however privileged, reaches it through the web front."""
        text = (ROOT / "deploy" / "compose" / "nginx.conf").read_text(encoding="utf-8")
        block = re.search(r"location /prom/api/v1/admin/ \{([^}]*)\}", text)
        self.assertIsNotNone(block, "nginx.conf has no location for the admin API")
        self.assertEqual(block.group(1).strip(), "return 403;")

    def test_nothing_is_generated_into_the_read_only_image(self):
        """The web container's root filesystem is read-only: what the start-up
        scripts write, and what nginx.conf includes from them, is in /run."""
        compose = ROOT / "deploy" / "compose"
        text = (compose / "nginx.conf").read_text(encoding="utf-8")
        for include in re.findall(r"^\s*include (\S+);", text, re.M):
            self.assertTrue(include.startswith("/run/unidash/"), include)
        for cert in re.findall(r"^\s*ssl_certificate(?:_key)? (\S+);", text, re.M):
            self.assertTrue(cert.startswith("/run/unidash/tls/"), cert)
        self.assertIn("proxy_max_temp_file_size 16m;", text)
        for script in ("web-tls.sh", "web-allow.sh", "web-host.sh", "web-status.sh"):
            body = (compose / script).read_text(encoding="utf-8")
            self.assertNotRegex(body, r'(OUT|HSTS|TLS)="?\$?\{?[A-Z_]*:?-?/etc/nginx', script)
            self.assertIn("/run/unidash/", body, script)


class WebStatusTests(unittest.TestCase):
    """What the web front's status port says about itself beyond its counters,
    worked out at container start by web-status.sh (see that file)."""

    COMPOSE = ROOT / "deploy" / "compose"

    def test_the_status_map_is_included_and_published(self):
        conf = (self.COMPOSE / "nginx.conf").read_text(encoding="utf-8")
        self.assertIn("include /run/unidash/unidash-status.map;", conf)
        self.assertIn("process_start_time_seconds $unidash_started", conf)
        dockerfile = (self.COMPOSE / "Dockerfile.web").read_text(encoding="utf-8")
        self.assertIn("deploy/compose/web-status.sh /docker-entrypoint.d/43-unidash-status.sh",
                      dockerfile, "after 40-unidash-tls.sh, which puts the certificate in place")

        for must in ("$unidash_tls_not_after", 'source=\\"$unidash_tls_source\\"',
                     "unidash_tls_certificate_expiry_timestamp_seconds"):
            self.assertIn(must, conf, must)

    def run_script(self, cert: Path, mounted: Path) -> dict[str, str]:
        out = cert.parent / "unidash-status.map"
        # Justified noqa below: our own script, a fixed argument list, no shell string.
        subprocess.run(  # noqa: S603
            [shutil.which("sh"), str(self.COMPOSE / "web-status.sh")], check=True,
            capture_output=True,
            env={**os.environ, "UNIDASH_STATUS_MAP": str(out), "UNIDASH_STATUS_CERT": str(cert),
                 "UNIDASH_STATUS_MOUNTED_CERT": str(mounted)})
        text = out.read_text(encoding="utf-8")
        return dict(re.findall(r"map \$pid \$(\w+) \{ default ([^;]+); \}", text))

    @unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
    def test_the_script_writes_a_map_nginx_can_read(self):
        before = int(time.time())
        tmp = Path(tempfile.mkdtemp())
        got = self.run_script(tmp / "cert.pem", tmp / "none.crt")
        self.assertLessEqual(before, int(got["unidash_started"]))
        self.assertLessEqual(int(got["unidash_started"]), time.time() + 1)
        # No certificate to read: NaN, which no rule matches, and not a
        # failure - a status figure must not keep the site from starting.
        self.assertEqual(got["unidash_tls_not_after"], "NaN")
        self.assertEqual(got["unidash_tls_source"], "generated")

    @unittest.skipUnless(shutil.which("sh") and shutil.which("openssl"), "needs a shell and openssl")
    def test_the_certificate_expiry_is_the_served_certificates_notafter(self):
        import ssl

        tmp = Path(tempfile.mkdtemp())
        cert = tmp / "cert.pem"
        # Justified noqa below: a fixed argument list to make a throwaway certificate.
        made = subprocess.run(  # noqa: S603
            [shutil.which("openssl"), "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "45",
             "-subj", "/CN=unidash.test", "-keyout", str(tmp / "key.pem"), "-out", str(cert)],
            capture_output=True)
        if made.returncode != 0:
            self.skipTest(f"this openssl cannot make a certificate: {made.stderr[:200]!r}")
        expected = ssl.cert_time_to_seconds(ssl._ssl._test_decode_cert(str(cert))["notAfter"])

        got = self.run_script(cert, tmp / "not-mounted.crt")
        if got["unidash_tls_not_after"] == "NaN":
            self.skipTest("this openssl has no -dateopt (OpenSSL 3); the web image's has")
        self.assertEqual(int(got["unidash_tls_not_after"]), expected)
        self.assertEqual(got["unidash_tls_source"], "generated", "nothing mounted: the fallback")

        shutil.copyfile(cert, tmp / "unidash.crt")
        got = self.run_script(cert, tmp / "unidash.crt")
        self.assertEqual(got["unidash_tls_source"], "mounted", "web-tls.sh copies it byte for byte")


def _policies(text: str) -> list[str]:
    return re.findall(r'add_header Content-Security-Policy "([^"]*)" always;', text)


def _directive(policy: str, name: str) -> str:
    for part in policy.split(";"):
        part = part.strip()
        if part.split(" ", 1)[0] == name:
            return part
    raise AssertionError(f"no {name} in {policy!r}")


class ContentSecurityPolicyTests(unittest.TestCase):
    """style-src without 'unsafe-inline': the inline stylesheet by its hash.

    The build hashes the <style> it folds into index.html and writes
    csp-hashes.json beside it (vite.config.js); web-csp.sh turns that into
    $unidash_style_hashes at container start; every policy nginx sends names
    the variable. A policy left with 'unsafe-inline' would still work, which
    is why only a test notices.
    """

    COMPOSE = ROOT / "deploy" / "compose"

    def assert_hashed(self, policy: str) -> None:
        style = _directive(policy, "style-src")
        self.assertEqual(style, "style-src 'self' $unidash_style_hashes", policy)
        self.assertNotIn("unsafe-inline", policy)
        self.assertEqual(_directive(policy, "script-src"), "script-src 'self'")

    def test_every_policy_the_container_sends_is_hashed(self):
        conf = (self.COMPOSE / "nginx.conf").read_text(encoding="utf-8")
        policies = _policies(conf)
        self.assertEqual(len(policies), 3, "the server block, /assets/ and /")
        for policy in policies:
            self.assert_hashed(policy)
        self.assertNotIn("'unsafe-inline'", conf.split("server_tokens off;", 1)[1])
        self.assertIn("include /run/unidash/unidash-csp.map;", conf)

    def test_the_image_runs_the_script_before_nginx(self):
        dockerfile = (self.COMPOSE / "Dockerfile.web").read_text(encoding="utf-8")
        self.assertIn("deploy/compose/web-csp.sh /docker-entrypoint.d/44-unidash-csp.sh", dockerfile)
        # The dashboard lands in the web root, where the script looks for the manifest.
        self.assertIn("COPY --from=build /src/dist /usr/share/nginx/html", dockerfile)
        script = (self.COMPOSE / "web-csp.sh").read_text(encoding="utf-8")
        self.assertIn("/usr/share/nginx/html/csp-hashes.json", script)
        self.assertIn("/run/unidash/unidash-csp.map", script)

    def test_the_build_writes_the_manifest_the_script_reads(self):
        vite = (ROOT / "vite.config.js").read_text(encoding="utf-8")
        self.assertIn("'csp-hashes.json'", vite)
        self.assertIn("'style-src'", vite)
        package = (ROOT / "package.json").read_text(encoding="utf-8")
        self.assertIn('"csp": "node scripts/check-csp.mjs"', package)
        self.assertIn("npm run csp", (ROOT / "Jenkinsfile").read_text(encoding="utf-8"))

    # --- the script ---------------------------------------------------------

    def run_script(self, manifest: str | None) -> tuple[subprocess.CompletedProcess, Path]:
        tmp = Path(tempfile.mkdtemp())
        path = tmp / "csp-hashes.json"
        if manifest is not None:
            path.write_text(manifest, encoding="utf-8")
        out = tmp / "unidash-csp.map"
        # Justified noqa below: our own script, a fixed argument list, no shell string.
        done = subprocess.run(  # noqa: S603
            [shutil.which("sh"), str(self.COMPOSE / "web-csp.sh")], capture_output=True, text=True,
            env={**os.environ, "UNIDASH_CSP_MANIFEST": str(path), "UNIDASH_CSP_MAP": str(out)})
        return done, out

    HASH = "sha256-6KCQh8qh0CW06EhWpbQx1Zce/D1vgV+3M2dPNUZptl4="

    @unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
    def test_the_script_writes_the_hash_as_an_nginx_variable(self):
        done, out = self.run_script('{\n  "style-src": [\n    "%s"\n  ]\n}\n' % self.HASH)
        self.assertEqual(done.returncode, 0, done.stderr)
        text = out.read_text(encoding="utf-8")
        self.assertIn("map $pid $unidash_style_hashes { default \"'%s'\"; }" % self.HASH, text)

    @unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
    def test_two_stylesheets_are_two_sources(self):
        other = "sha256-" + "A" * 43 + "="
        done, out = self.run_script('{"style-src": ["%s", "%s"]}' % (self.HASH, other))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("default \"'%s' '%s'\";" % (self.HASH, other), out.read_text(encoding="utf-8"))

    @unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
    def test_no_manifest_stops_the_container_rather_than_opening_the_policy(self):
        for manifest in (None, "{}", '{"style-src": ["sha256-short="]}',
                         '{"style-src": ["sha256-%s"]}' % ("A" * 42 + "'="),
                         '{"style-src": ["sha256-%s"]}' % ("A" * 42 + ";=")):
            with self.subTest(manifest=manifest):
                done, out = self.run_script(manifest)
                self.assertNotEqual(done.returncode, 0, done.stdout)
                self.assertIn("unidash-csp: ERROR", done.stderr)
                self.assertFalse(out.exists(), "nothing written for nginx to read")

    @unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
    def test_the_hash_is_the_one_a_browser_computes(self):
        """sha256 of the <style> element's text, base64 - worked out here from
        the same bytes, so the build's step is checked against the standard."""
        dist = ROOT / "dist"
        if not (dist / "index.html").is_file() or not (dist / "csp-hashes.json").is_file():
            self.skipTest("no build in dist/")
        html = (dist / "index.html").read_text(encoding="utf-8")
        styles = re.findall(r"<style\b[^>]*>(.*?)</style>", html, re.S)
        expected = ["sha256-" + base64.b64encode(hashlib.sha256(s.encode("utf-8")).digest()).decode()
                    for s in styles]
        self.assertEqual(json.loads((dist / "csp-hashes.json").read_text(encoding="utf-8"))["style-src"], expected)


# --- Network devices: the SNMP exporter and the jobs that use it -------------
#
# Structure, read as YAML: PyYAML comes with the API's own dependencies
# (uvicorn's), so it is there wherever the suite runs, but a bare checkout
# without it skips these rather than failing on an import.
try:
    import yaml
except ImportError:  # pragma: no cover - present in every environment that runs CI
    yaml = None

PROMETHEUS_FILES = {
    "canonical": (ROOT / "prometheus" / "prometheus.yml", "127.0.0.1:9116"),
    "compose": (ROOT / "deploy" / "compose" / "prometheus.yml", "snmp-exporter:9116"),
}


def _load(path: Path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _job(config: dict, name: str) -> dict:
    return next(j for j in config["scrape_configs"] if j["job_name"] == name)


def _expand(match: re.Match, replacement: str) -> str:
    """`$1` and `${1}` in a relabel replacement, from the regex's match."""
    return re.sub(r"\$\{?(\d+)\}?", lambda ref: match.group(int(ref.group(1))) or "", replacement)


def relabel(labels: dict[str, str], rules: list[dict]) -> dict[str, str] | None:
    """Prometheus' relabelling, for the actions these configs use: replace,
    keep and drop. Anchored regexes, `;`-joined sources, `${1}` references,
    and an empty result deleting the label, as Prometheus does. None when the
    target is dropped."""
    out = dict(labels)
    for rule in rules:
        action = rule.get("action", "replace")
        regex = re.compile(f"^(?:{rule.get('regex', '(.*)')})$")
        value = rule.get("separator", ";").join(out.get(s, "") for s in rule.get("source_labels", []))
        m = regex.match(value)
        if action == "keep" and not m:
            return None
        if action == "drop" and m:
            return None
        if action == "replace" and m:
            repl = _expand(m, rule.get("replacement", "$1"))
            if repl:
                out[rule["target_label"]] = repl
            else:
                out.pop(rule["target_label"], None)
    return out


def _target(address: str, os_kind: str, device_type: str | None = None) -> dict[str, str]:
    """One target as the API's file_sd document gives it (store._write_targets)."""
    labels = {"__address__": address, "server_id": "abc123", "server_name": "core-sw1", "os": os_kind,
              "server_state": "active", "host_server_id": "abc123"}
    if device_type:
        labels["device_type"] = device_type
    return labels


def _scrape_labels(job: dict, target: dict[str, str]) -> dict[str, str] | None:
    """A target after the job's relabelling, starting as Prometheus does:
    each `params` entry's FIRST value as a `__param_<name>` label."""
    start = {f"__param_{k}": v[0] for k, v in job.get("params", {}).items()}
    return relabel({**start, **target}, job["relabel_configs"])


#: What each device type is asked for: the unidash_snmp job's module list
#: per `device_type` (prometheus.yml), as the exporter receives it.
MODULES_BY_TYPE = {
    "switch": "if_mib,system,host_resources,cisco_device,arista_sw,juniper,mikrotik,dell_network,dlink",
    "router": "if_mib,system,host_resources,cisco_device,arista_sw,juniper,mikrotik,dell_network,dlink",
    "firewall": "if_mib,system,host_resources,paloalto_fw,sophos_xg,cisco_device,juniper",
    "wap": "if_mib,system,host_resources,ubiquiti_unifi,eap,cisco_wlc",
    "nic": "if_mib,system,host_resources,cisco_imc,dell,hpe",
    "nas": "if_mib,system,host_resources,synology,readynas",
    "ups": "if_mib,system,ups_mib,apcups,cyberpower,powercom",
    "pdu": "if_mib,system,raritan_pdu2,raritan_pdu2_digits,servertech_sentry3,servertech_sentry4,"
           "infrapower_pdu,liebert_pdu,apcups",
    "sensor": "if_mib,system,entity_sensor,akcp_sensorprobe,netbotz,apcups",
}


@unittest.skipUnless(yaml, "needs PyYAML")
class SnmpJobTests(unittest.TestCase):
    def test_the_fleet_job_leaves_network_devices_to_the_snmp_job(self):
        for name, (path, _) in PROMETHEUS_FILES.items():
            with self.subTest(name):
                fleet = _job(_load(path), "unidash")
                rules = fleet.get("relabel_configs", [])
                self.assertIsNone(relabel(_target("10.1.2.3:161", "network"), rules),
                                  "scraped by the fleet job, a device's address:161 only reads down")
                self.assertIsNotNone(relabel(_target("10.1.2.4:9100", "linux"), rules))
                self.assertIsNotNone(relabel(_target("10.1.2.5:9182", "windows"), rules))

    def test_the_snmp_job_asks_the_exporter_about_the_device(self):
        for name, (path, exporter) in PROMETHEUS_FILES.items():
            with self.subTest(name):
                job = _job(_load(path), "unidash_snmp")
                self.assertEqual(job["metrics_path"], "/snmp")
                self.assertEqual(job["params"]["auth"], ["unidash"])
                # One value: Prometheus replaces only a list's first entry
                # with __param_module, and keeps the rest.
                self.assertEqual(job["params"]["module"], ["if_mib,system,host_resources"])
                files = [f for sd in job["file_sd_configs"] for f in sd["files"]]
                self.assertEqual([Path(f).name for f in files], ["servers.json"],
                                 "the document the API writes (UNIDASH_TARGETS_FILE)")
                rules = job["relabel_configs"]

                got = relabel(_target("10.1.2.3:161", "network"), rules)
                self.assertEqual(got["__address__"], exporter)
                self.assertEqual(got["__param_target"], "10.1.2.3", "161 is the exporter's own default")
                self.assertEqual(got["instance"], "10.1.2.3:161", "the device, not the exporter")
                # Everything ServerDown and unidash_active fold on survives.
                for label in ("server_id", "server_name", "server_state", "os", "host_server_id"):
                    self.assertEqual(got[label], _target("x", "network")[label], label)

                other = relabel(_target("switch.example.net:1161", "network"), rules)
                self.assertEqual(other["__param_target"], "switch.example.net:1161")
                # A port that merely ends in 161 is not 161.
                self.assertEqual(relabel(_target("10.1.2.3:3161", "network"), rules)["__param_target"],
                                 "10.1.2.3:3161")

                for os_kind, address in (("linux", "10.1.2.4:9100"), ("windows", "10.1.2.5:9182")):
                    self.assertIsNone(relabel(_target(address, os_kind), rules), os_kind)

    def test_each_device_type_is_asked_for_its_own_modules(self):
        from app.models import DeviceType

        self.assertEqual(set(MODULES_BY_TYPE), {t.value for t in DeviceType}, "every type has a list")
        for name, (path, _) in PROMETHEUS_FILES.items():
            job = _job(_load(path), "unidash_snmp")
            for device_type, modules in MODULES_BY_TYPE.items():
                with self.subTest(name, device_type=device_type):
                    got = _scrape_labels(job, _target("10.1.2.3:161", "network", device_type))
                    self.assertEqual(got["__param_module"], modules)
                    self.assertEqual(got["device_type"], device_type, "the label stays on every series")
                    self.assertEqual(got["__param_target"], "10.1.2.3")
            with self.subTest(name, device_type=None):
                # A targets document from before the label: the three modules
                # every network device was asked for until then.
                got = _scrape_labels(job, _target("10.1.2.3:161", "network"))
                self.assertEqual(got["__param_module"], "if_mib,system,host_resources")
                self.assertEqual(_scrape_labels(job, _target("10.1.2.3:161", "network", "toaster"))["__param_module"],
                                 "if_mib,system,host_resources")

    def test_every_type_reads_the_interfaces_and_the_system_group(self):
        for device_type, modules in MODULES_BY_TYPE.items():
            listed = modules.split(",")
            self.assertEqual(listed[:2], ["if_mib", "system"], device_type)
            self.assertEqual(len(listed), len(set(listed)), f"{device_type}: a module asked twice is collected twice")
            no_cpu = device_type in ("ups", "pdu", "sensor")
            self.assertEqual("host_resources" not in listed, no_cpu, device_type)

    def test_the_exporter_itself_is_scraped_as_part_of_the_stack(self):
        for name, (path, exporter) in PROMETHEUS_FILES.items():
            with self.subTest(name):
                job = _job(_load(path), "snmp_exporter")
                (static,) = job["static_configs"]
                self.assertEqual(static["targets"], [exporter])
                self.assertEqual(static["labels"]["os"], "internal")
        rules = (ROOT / "prometheus" / "alert.rules.yml").read_text(encoding="utf-8")
        self.assertRegex(rules, r'up\{job=~"[^"]*\bsnmp_exporter\b[^"]*"\} == 0',
                         "PrometheusTargetMissing must cover it")


@unittest.skipUnless(yaml, "needs PyYAML")
class SnmpExporterServiceTests(unittest.TestCase):
    def setUp(self):
        self.compose = _load(ROOT / "docker-compose.yml")
        self.service = self.compose["services"]["snmp-exporter"]

    def test_the_image_is_pinned_and_carries_our_config(self):
        inline = self.service["build"]["dockerfile_inline"]
        self.assertRegex(inline, r"FROM prom/snmp-exporter:v[0-9.]+@sha256:[0-9a-f]{64}\n")
        self.assertIn("COPY deploy/compose/snmp.yml /etc/snmp_exporter/snmp.yml", inline)
        self.assertEqual(self.service["image"], "unidash-snmp-exporter:${UNIDASH_VERSION:-latest}")

    def test_it_is_hardened_like_every_other_service(self):
        s = self.service
        self.assertEqual(s["cap_drop"], ["ALL"])
        self.assertNotIn("cap_add", s)
        self.assertIn("no-new-privileges:true", s["security_opt"])
        self.assertEqual(s["logging"]["driver"], "json-file")
        self.assertIn("max-size", s["logging"]["options"])
        self.assertTrue(s["mem_limit"] and s["cpus"])
        self.assertEqual(s["user"], "65534:65534", "nobody, not the image's root")
        self.assertNotIn("ports", s, "only web publishes ports")
        self.assertEqual(s["networks"], ["unidash"])
        self.assertEqual(s["restart"], "unless-stopped")
        self.assertIn("settings-init", s["depends_on"])

    def test_it_loads_the_credentials_from_the_settings_volume_read_only(self):
        s = self.service
        (mount,) = s["volumes"]
        self.assertEqual((mount["source"], mount["volume"]["subpath"], mount["read_only"]),
                         ("settings", "snmp", True))
        self.assertEqual(s["command"][:2], ["--config.file=/etc/snmp_exporter/snmp.yml",
                                            f"--config.file={mount['target']}/auths.yml"])
        # Every module of the longest type's list at once, or a device that
        # does not answer queues its modules past the scrape timeout
        # (TIMEOUTS in snmp.yml: 18s at three, 6s at nine, measured).
        (flag,) = [c for c in s["command"] if c.startswith("--snmp.module-concurrency=")]
        longest = max(len(m.split(",")) for m in MODULES_BY_TYPE.values())
        self.assertEqual(int(flag.split("=", 1)[1]), longest)

    def test_the_header_counts_the_services(self):
        header = (ROOT / "docker-compose.yml").read_text(encoding="utf-8").splitlines()[0]
        self.assertIn("nine containers", header)
        long_running = [n for n, s in self.compose["services"].items()
                        if "profiles" not in s and s.get("restart") != "no"]
        self.assertEqual(len(long_running), 9, long_running)


@unittest.skipUnless(yaml, "needs PyYAML")
class SnmpConfigTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Once for the class: with every vendor's modules the file is 50,000
        # lines, and parsing it per test was most of this module's run time.
        # libyaml's loader where PyYAML was built with it, for the same reason.
        loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
        text = (ROOT / "deploy" / "compose" / "snmp.yml").read_text(encoding="utf-8")
        cls.snmp = yaml.load(text, Loader=loader)

    def test_every_module_the_job_asks_for_exists(self):
        job = _job(_load(ROOT / "prometheus" / "prometheus.yml"), "unidash_snmp")
        asked = [v for value in job["params"]["module"] for v in value.split(",")]
        for rule in job["relabel_configs"]:
            if rule.get("target_label") == "__param_module":
                asked += rule["replacement"].split(",")
        for module in asked:
            self.assertIn(module, self.snmp["modules"])
        self.assertEqual(set(asked), {m for ms in MODULES_BY_TYPE.values() for m in ms.split(",")})

    def test_every_metric_and_lookup_is_fetched(self):
        """Our own modules' walks name columns rather than whole tables (the
        vendor ones walk tables), so a metric or a lookup added without its
        column would silently publish nothing."""
        def covered(oid, fetched):
            return any(oid == o or oid.startswith(o + ".") for o in fetched)

        for name, module in self.snmp["modules"].items():
            walks = module.get("walk", [])
            fetched = [*walks, *(g.rsplit(".", 1)[0] for g in module.get("get", []))]
            for metric in module["metrics"]:
                with self.subTest(module=name, metric=metric["name"]):
                    self.assertTrue(covered(metric["oid"], fetched))
                    # A lookup without an OID copies one of the row's own
                    # indexes into a label (servertech_sentry4's do); there is
                    # nothing to walk for it.
                    for lookup in metric.get("lookups", []):
                        if "oid" in lookup:
                            self.assertTrue(covered(lookup["oid"], walks), lookup["oid"])

    def test_no_type_is_asked_for_one_series_twice(self):
        """The exporter fails the whole scrape on a series collected twice,
        so no two modules of one type's list may publish a metric of the same
        name - except the pairs that are different vendors' OIDs, which no one
        device answers both of (snmp.yml, WHERE THIS CAME FROM)."""
        rival_vendors = {frozenset({"synology", "readynas"}), frozenset({"cyberpower", "powercom"})}
        for device_type, modules in MODULES_BY_TYPE.items():
            owners: dict[str, set[str]] = {}
            for module in modules.split(","):
                for metric in self.snmp["modules"][module]["metrics"]:
                    owners.setdefault(metric["name"], set()).add(module)
            for metric, mods in owners.items():
                if len(mods) > 1:
                    self.assertIn(frozenset(mods), rival_vendors, f"{device_type}: {metric} in {sorted(mods)}")

    def test_the_hand_written_modules_name_the_oids_their_mibs_define(self):
        """Pinned to the OIDs read off each MIB (the comment above them in
        snmp.yml says which): a typo in one is a module that walks nothing."""
        mods = self.snmp["modules"]
        oid = {m["name"]: m["oid"] for n in ("entity_sensor", "akcp_sensorprobe", "netbotz", "raritan_pdu2_digits")
               for m in mods[n]["metrics"]}
        self.assertEqual(oid["entPhySensorValue"], "1.3.6.1.2.1.99.1.1.1.4")
        self.assertEqual(oid["entPhySensorScale"], "1.3.6.1.2.1.99.1.1.1.2")
        self.assertEqual(oid["entPhySensorPrecision"], "1.3.6.1.2.1.99.1.1.1.3")
        self.assertEqual(oid["entPhySensorOperStatus"], "1.3.6.1.2.1.99.1.1.1.5")
        self.assertIn("1.3.6.1.2.1.47.1.1.1.1.7", mods["entity_sensor"]["walk"], "entPhysicalName")
        self.assertEqual(oid["sensorProbeTempDegree"], "1.3.6.1.4.1.3854.1.2.2.1.16.1.3")
        self.assertEqual(oid["sensorProbeHumidityPercent"], "1.3.6.1.4.1.3854.1.2.2.1.17.1.3")
        self.assertEqual(oid["tempSensorValue"], "1.3.6.1.4.1.5528.100.4.1.1.1.2")
        self.assertEqual(oid["humiSensorValue"], "1.3.6.1.4.1.5528.100.4.1.2.1.2")
        self.assertEqual(oid["inletSensorDecimalDigits"], "1.3.6.1.4.1.13742.6.3.3.4.1.7")
        self.assertEqual(oid["outletSensorDecimalDigits"], "1.3.6.1.4.1.13742.6.3.5.4.1.7")
        # The digits are indexed like the readings they scale.
        readings = {m["name"]: m for m in mods["raritan_pdu2"]["metrics"]}
        for digits, reading in (("inletSensorDecimalDigits", "measurementsInletSensorValue"),
                                ("outletSensorDecimalDigits", "measurementsOutletSensorValue")):
            ours = next(m for m in mods["raritan_pdu2_digits"]["metrics"] if m["name"] == digits)
            self.assertEqual(ours["indexes"], readings[reading]["indexes"], digits)

    def test_a_dead_device_fails_inside_the_scrape_timeout(self):
        timeout = _load(ROOT / "prometheus" / "prometheus.yml")["global"]["scrape_timeout"]
        limit = int(timeout.rstrip("s"))
        for name, module in self.snmp["modules"].items():
            per_request = int(module["timeout"].rstrip("s"))
            self.assertLess(per_request * (module["retries"] + 1), limit, name)

    def test_the_credentials_the_job_presents_live_in_the_settings_volume(self):
        # The exporter refuses an auth defined in two of its files, so
        # `unidash` must be in the settings file and nowhere in the image's.
        self.assertNotIn("unidash", self.snmp["auths"])
        self.assertEqual(self.snmp["auths"]["public_v2"]["version"], 2)
        spec = importlib.util.spec_from_file_location("settings_tool", ROOT / "deploy" / "compose" / "settings.py")
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        made = yaml.safe_load(tool.SNMP_AUTHS)
        self.assertEqual(made["auths"]["unidash"], {"version": 2, "community": "public"})


class ComposeFileCase(unittest.TestCase):
    """The compose files, parsed with the YAML merge keys resolved - which is
    how compose reads them too, so a service's anchors count as its own."""

    COMPOSE_FILES = ("docker-compose.yml", "deploy/compose/backup-share.yml",
                     "deploy/compose/ci-smoke.yml")

    @classmethod
    def setUpClass(cls):
        try:
            import yaml
        except ImportError:  # pragma: no cover - in the lock, via uvicorn[standard]
            raise unittest.SkipTest("needs PyYAML") from None

        class Loader(yaml.SafeLoader):
            pass

        # compose's own merge tags, in the overlays.
        for tag in ("!override", "!reset"):
            Loader.add_constructor(tag, lambda loader, node: (
                loader.construct_sequence(node) if isinstance(node, yaml.SequenceNode)
                else loader.construct_mapping(node) if isinstance(node, yaml.MappingNode)
                else loader.construct_scalar(node)))
        cls.docs = {name: yaml.load((ROOT / name).read_text(encoding="utf-8"), Loader=Loader)  # noqa: S506 - a SafeLoader
                    for name in cls.COMPOSE_FILES}
        cls.services = cls.docs["docker-compose.yml"]["services"]


class ComposeHardeningTests(ComposeFileCase):
    """What docker-compose.yml promises every container (its HARDENING block):
    a read-only root filesystem, a PID limit, and a size cap on every tmpfs
    that stands in for the paths a service writes."""

    def test_every_service_is_read_only_with_a_pid_limit(self):
        for name, service in self.services.items():
            with self.subTest(service=name):
                self.assertIs(service.get("read_only"), True)
                self.assertIsInstance(service.get("pids_limit"), int)
                self.assertGreater(service["pids_limit"], 0)
                self.assertEqual(service.get("security_opt"), ["no-new-privileges:true"])
                self.assertEqual(service.get("cap_drop"), ["ALL"])

    def test_a_service_an_overlay_adds_is_hardened_too(self):
        """The overlays only change services the base file defines; one that
        brings a service of its own must bring the same promises with it."""
        for name in self.COMPOSE_FILES[1:]:
            for service, body in (self.docs[name].get("services") or {}).items():
                if service in self.services:
                    continue
                with self.subTest(file=name, service=service):
                    self.assertIs(body.get("read_only"), True)
                    self.assertIsInstance(body.get("pids_limit"), int)

    def test_every_service_has_a_capped_tmp_and_every_tmpfs_a_size(self):
        for name, service in self.services.items():
            with self.subTest(service=name):
                mounts = service.get("tmpfs") or []
                self.assertIn("/tmp", [m.split(":", 1)[0] for m in mounts])
                for mount in mounts:
                    self.assertRegex(mount, r"^/[^:]+:(.*,)?size=\d+[km]", mount)

    def test_the_paths_each_image_writes_are_writable(self):
        """Found by running each image read-only (OPERATIONS.md, "Read-only
        containers"): take one away and that service stops at start."""
        def tmpfs(service):
            return {m.split(":", 1)[0] for m in self.services[service].get("tmpfs") or []}

        self.assertLessEqual({"/run", "/var/cache/nginx", "/tmp"}, tmpfs("web"))
        self.assertLessEqual({"/var/run/postgresql", "/tmp"}, tmpfs("postgres"))
        for service in ("scheduler", "backup", "drill", "rehearsal", "restore", "restore-history"):
            self.assertIn("/tmp", tmpfs(service), service)
        mode = next(m for m in self.services["web"]["tmpfs"] if m.startswith("/run:"))
        self.assertIn("mode=0755", mode, "nginx's master writes its pid file as root; nobody else may")


class BackupHistoryComposeTests(ComposeFileCase):
    """The compose half of backing up Prometheus's and Alertmanager's data."""

    def volumes(self, service):
        return [v for v in self.services[service].get("volumes") or [] if isinstance(v, str)]

    def test_the_admin_api_is_on_and_prometheus_sweeps_its_own_snapshots(self):
        prometheus = self.services["prometheus"]
        self.assertIn("--web.enable-admin-api", prometheus["command"])
        self.assertNotIn("--web.enable-lifecycle", prometheus["command"])
        inline = prometheus["build"]["dockerfile_inline"]
        self.assertIn("COPY --chmod=755 deploy/compose/prometheus-entry.sh /bin/unidash-prometheus", inline)
        self.assertIn('ENTRYPOINT ["/bin/unidash-prometheus"]', inline)
        self.assertNotIn("ports", prometheus, "the admin API must never be published")
        entry = (ROOT / "deploy" / "compose" / "prometheus-entry.sh").read_text(encoding="utf-8")
        self.assertIn("SNAPSHOTS=/prometheus/snapshots", entry)
        self.assertIn('find "$SNAPSHOTS" -mindepth 1 -maxdepth 1 -type d -mmin +120 -exec rm -rf {} +', entry)
        self.assertIn('exec /bin/prometheus "$@"', entry)

    def test_the_backup_reads_both_data_volumes_read_only(self):
        for service in ("scheduler", "backup"):
            with self.subTest(service=service):
                volumes = self.volumes(service)
                self.assertIn("promdata:/prometheus-data:ro", volumes)
                self.assertIn("amdata:/alertmanager-data:ro", volumes)
                env = self.services[service]["environment"]
                self.assertEqual(env["UNIDASH_PROM_DATA_DIR"], "/prometheus-data")
                self.assertEqual(env["UNIDASH_ALERTMANAGER_DATA_DIR"], "/alertmanager-data")
                self.assertEqual(env["UNIDASH_PROM_URL"], "http://prometheus:9090")
        for service in ("api", "drill", "rehearsal", "restore"):
            self.assertFalse([v for v in self.volumes(service) if v.startswith(("promdata:", "amdata:"))],
                             service)

    def test_restore_history_writes_them_as_their_owner_and_nothing_else(self):
        service = self.services["restore-history"]
        self.assertEqual(service["user"], "65534:65534")
        self.assertEqual(service["profiles"], ["ops"])
        volumes = self.volumes("restore-history")
        self.assertIn("backups:/backups:ro", volumes)
        self.assertIn("promdata:/prometheus", volumes)
        self.assertIn("amdata:/alertmanager", volumes)
        self.assertFalse([v for v in volumes if v.startswith(("data:", "settings:", "pgdata:"))])
        self.assertEqual(service["entrypoint"], ["python", "deploy/restore.py"])

    def test_the_rehearsal_runs_through_the_scheduler_and_is_in_the_image(self):
        self.assertEqual(self.services["rehearsal"]["command"],
                         ["python", "deploy/scheduler.py", "--run-now", "rehearsal"])
        dockerfile = (ROOT / "deploy" / "compose" / "Dockerfile.api").read_text(encoding="utf-8")
        self.assertIn("deploy/restore-rehearsal.py", dockerfile)

    def test_every_operational_script_is_in_the_image(self):
        """The COPY lists deploy/*.py one by one; a script the others import
        (ops_requests.py, backup.py) left off it is a scheduler or control
        service that cannot start."""
        dockerfile = (ROOT / "deploy" / "compose" / "Dockerfile.api").read_text(encoding="utf-8")
        copies = [line.split() for line in dockerfile.splitlines() if line.startswith("COPY deploy/")]
        copied = {part for line in copies for part in line[1:-1]}
        for script in sorted((ROOT / "deploy").glob("*.py")):
            self.assertIn(f"deploy/{script.name}", copied, script.name)


class EventsServiceTests(ComposeFileCase):
    """The events receiver (backend/app/events_receiver.py): the one service
    besides web that publishes ports, so the one whose shape matters most."""

    def setUp(self):
        self.service = self.services["events"]

    def test_it_runs_the_receiver_from_the_api_image_unprivileged(self):
        s = self.service
        self.assertEqual(s["image"], "unidash-api:${UNIDASH_VERSION:-latest}")
        self.assertEqual((s["working_dir"], s["command"]), ("/srv/backend", ["python", "-m", "app.events_receiver"]))
        self.assertNotIn("user", s, "the image's own unprivileged user, 10001")
        self.assertNotIn("cap_add", s, "no capability back, not even NET_BIND_SERVICE")
        self.assertNotIn("privileged", s)
        self.assertNotIn("network_mode", s)
        self.assertEqual(s["networks"], ["unidash"])
        self.assertEqual(s["restart"], "unless-stopped")
        self.assertTrue(s["mem_limit"] and s["cpus"])

    def test_the_host_s_udp_ports_land_on_unprivileged_ones_by_setting(self):
        s = self.service
        self.assertEqual(s["ports"], ["${UNIDASH_TRAP_PORT:-162}:1162/udp", "${UNIDASH_SYSLOG_PORT:-514}:1514/udp"])
        env = s["environment"]
        self.assertEqual((env["UNIDASH_EVENTS_TRAP_PORT"], env["UNIDASH_EVENTS_SYSLOG_PORT"]), ("1162", "1514"))
        # The API is told the same host ports, for the panel's empty state.
        api = self.services["api"]["environment"]
        self.assertEqual((api["UNIDASH_TRAP_PORT"], api["UNIDASH_SYSLOG_PORT"]),
                         ("${UNIDASH_TRAP_PORT:-162}", "${UNIDASH_SYSLOG_PORT:-514}"))
        # And the smoke run beside a real stack binds neither.
        self.assertEqual(self.docs["deploy/compose/ci-smoke.yml"]["services"]["events"]["ports"], [])

    def test_it_reads_its_own_settings_file_and_no_other(self):
        s = self.service
        (mount,) = s["volumes"]
        self.assertEqual((mount["source"], mount["volume"]["subpath"], mount["read_only"]),
                         ("settings", "events", True))
        self.assertEqual(s["environment"]["UNIDASH_SETTINGS"], f"{mount['target']}/events.env")

    def test_it_starts_after_the_api_has_migrated_and_is_checked_on_its_own_port(self):
        s = self.service
        self.assertEqual(s["depends_on"]["api"]["condition"], "service_healthy")
        self.assertIn("settings-init", s["depends_on"])
        self.assertIn("127.0.0.1:9465/healthz", " ".join(s["healthcheck"]["test"]))

    def test_prometheus_scrapes_it_and_notices_it_gone(self):
        for path, target in ((ROOT / "prometheus" / "prometheus.yml", "127.0.0.1:9465"),
                             (ROOT / "deploy" / "compose" / "prometheus.yml", "events:9465")):
            with self.subTest(path.parent.name):
                job = _job(_load(path), "unidash_events")
                self.assertTrue(job["honor_labels"], "device families carry their own server_name")
                (static,) = job["static_configs"]
                self.assertEqual(static["targets"], [target])
        rules = (ROOT / "prometheus" / "alert.rules.yml").read_text(encoding="utf-8")
        self.assertRegex(rules, r'up\{job=~"[^"]*\bunidash_events\b[^"]*"\} == 0',
                         "PrometheusTargetMissing must cover it")


if __name__ == "__main__":
    unittest.main()
