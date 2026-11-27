#!/bin/sh
# Build the container stack, bring it up, and prove it works - then tear it down.
#
#   sh deploy/compose/smoke.sh                     # any Docker host, from the repo root
#   SMOKE_HOST=docker sh deploy/compose/smoke.sh   # CI (Docker-in-Docker)
#
# Building alone is not the test. Of the bugs the first real run of this stack
# hit, only one - pg_dump's version - showed at build time. Others (Postgres
# 18's data path, a Prometheus flag that does not parse, an invalid cookie
# setting) built fine and died on start, and a targets file Prometheus could
# not read started fine and simply did not work. So this starts the stack and uses it: the redirect, TLS, the page and
# every script and stylesheet it loads, the gates, sign-in, a Secure cookie, a
# server reaching Prometheus, the address allowlist, a backup recorded by the
# scheduler, a restore drill, and a real restore of that backup.
#
# Runs as its own compose project on its own subnet (ci-smoke.yml), so it can
# run beside a real stack on the same host without touching it. Always tears
# its own stack down, volumes included, whether it passed or not.
#
# POSIX sh, the docker CLI and curl (the CI job installs curl into the docker:28
# image; busybox wget there cannot be relied on for HTTPS). The signed-in
# checks run inside the api container (smoke_probe.py). On Git Bash run it with
# MSYS_NO_PATHCONV=1, or MSYS rewrites the container-side paths (/tmp/...,
# /etc/prometheus/...) into Windows ones before docker sees them.

set -eu

HOST="${SMOKE_HOST:-localhost}"
PORT="${SMOKE_PORT:-8089}"
TLS_PORT="${SMOKE_TLS_PORT:-8449}"
# The stack's one URL (set as UNIDASH_HOSTNAME below). Every other
# name is redirected, so every request below is made to this name, pinned to
# the Docker host's address with curl --resolve.
NAME=smoke.test
case "$HOST" in
  localhost|127.0.0.1) IP=127.0.0.1 ;;
  *) IP=$(getent hosts "$HOST" 2>/dev/null | awk '{print $1; exit}') ; IP=${IP:-$HOST} ;;
esac
PIN="--resolve $NAME:$TLS_PORT:$IP --resolve $NAME:$PORT:$IP"
ENV_FILE=".env.smoke"
# Response bodies nobody reads. A file rather than /dev/null: Git Bash runs
# a Windows curl, which cannot open the literal path /dev/null once
# MSYS_NO_PATHCONV has stopped it being translated.
DISCARD=$(mktemp)
# ...and for the same reason a /tmp path is no use to it either: on Git Bash,
# hand the native curl a Windows path. cygpath does not exist anywhere else.
if command -v cygpath >/dev/null 2>&1; then DISCARD=$(cygpath -m "$DISCARD"); fi

# Only the published ports: every secret is generated inside the smoke
# stack's own settings volume by settings-init, like a real first start, and
# nothing comes from the caller's environment.
{
  echo "UNIDASH_HTTP_PORT=$PORT"
  echo "UNIDASH_HTTPS_PORT=$TLS_PORT"
  # Its own image tag. Every image name in docker-compose.yml is
  # unidash-*:${UNIDASH_VERSION:-latest} whatever the project, so without this
  # the smoke build retagged the images a production stack on the same host
  # runs - and that stack's next `up -d` deployed whatever the smoke built.
  echo "UNIDASH_VERSION=smoke-$$"
} > "$ENV_FILE"

dc() {
  docker compose -p unidash-smoke --env-file "$ENV_FILE" \
    -f docker-compose.yml -f deploy/compose/ci-smoke.yml "$@"
}

finish() {
  code=$?
  if [ "$code" -ne 0 ]; then
    echo
    echo "=== smoke FAILED (exit $code) - service state and recent logs ==="
    dc ps -a || true
    dc logs --tail 40 || true
  fi
  # --rmi all: every service here is built, so these are this run's own
  # smoke-<pid> images and nothing else.
  dc --profile ops down -v --remove-orphans --rmi all >/dev/null 2>&1 || true
  rm -f "$ENV_FILE" "$DISCARD"
  exit "$code"
}
trap finish EXIT

say() { echo; echo "==> $*"; }

# GET a URL to stdout, failing on an HTTP error. -k because the smoke stack
# serves its self-signed fallback certificate: what is tested is that TLS is
# terminated and the site answers over it, not who signed the certificate.
fetch() { curl -fsSk $PIN "$1"; }

say "compose file is valid"
dc config --quiet

# Whatever an interrupted run left: the project name is the same every run,
# and a stack aborted while starting kept its volumes past the trap - the
# next run's "create the first admin" then found accounts already there.
dc --profile ops down -v --remove-orphans >/dev/null 2>&1 || true

say "build"
dc build

say "settings: generated in the volume, then set the way an operator would"
dc run --rm settings-init
dc --profile ops run --rm settings set web UNIDASH_HOSTNAME "$NAME"
dc --profile ops run --rm settings set web UNIDASH_ALSO_SERVE also.smoke.test
# No address restriction: the runner is not on an office network. The
# allowlist itself is tested below, against the script that builds it.
dc --profile ops run --rm settings set web UNIDASH_ALLOWED_NETS ""
dc --profile ops run --rm settings set api UNIDASH_LOG_FORMAT text
# Encrypted settings in every backup, so the backup, the drill and the restore
# below all go through the archive path - the one production should run.
dc --profile ops run --rm settings rotate backup-key >/dev/null
shown=$(dc --profile ops run --rm settings show)
echo "$shown" | grep -q 'UNIDASH_SECRET_KEY=<set>' || { echo "no signing key generated: $shown"; exit 1; }
echo "$shown" | grep -q 'UNIDASH_BACKUP_KEY=<set>' || { echo "no backup key: $shown"; exit 1; }
if echo "$shown" | grep -E 'PASSWORD=[^<]|SECRET_KEY=[^<]|TOKEN=[^<]|BACKUP_KEY=[^<]'; then
  echo "settings show printed a secret"
  exit 1
fi
echo "  - secrets generated and masked; web and api settings written"

say "start, and wait for every healthcheck"
# --wait fails if a service exits or never becomes healthy, which is how a
# crash-looping Postgres or API is caught rather than timed out on.
dc up -d --wait --wait-timeout 180

say "nothing is restarting"
sleep 5
restarting=$(dc ps --status restarting --services)
if [ -n "$restarting" ]; then
  echo "restarting: $restarting"
  exit 1
fi

say "port 80 only redirects, to HTTPS on the one URL"
redirect=$(curl -sS -o "$DISCARD" -w '%{http_code} %{redirect_url}' "http://$HOST:$PORT/api/health")
case "$redirect" in
  "301 https://$NAME/api/health") echo "  - $redirect" ;;
  *) echo "port 80 answered '$redirect', want a 301 to https://$NAME/api/health"; exit 1 ;;
esac

say "any other name on 443 is redirected, not served"
other=$(curl -sSk -o "$DISCARD" -w '%{http_code} %{redirect_url}' "https://$HOST:$TLS_PORT/servers?x=1")
case "$other" in
  "301 https://$NAME/servers?x=1") echo "  - $other" ;;
  *) echo "https://$HOST answered '$other', want a 301 to https://$NAME/servers?x=1"; exit 1 ;;
esac

say "a name listed in UNIDASH_ALSO_SERVE is served, not redirected"
ALSO=also.smoke.test
also=$(curl -sSk --resolve "$ALSO:$TLS_PORT:$IP" --resolve "$ALSO:$PORT:$IP" -o "$DISCARD" \
  -w '%{http_code}' "https://$ALSO:$TLS_PORT/api/health")
[ "$also" = "200" ] || { echo "https://$ALSO answered $also, want 200"; exit 1; }
also80=$(curl -sS --resolve "$ALSO:$PORT:$IP" -o "$DISCARD" -w '%{http_code} %{redirect_url}' "http://$ALSO:$PORT/x")
[ "$also80" = "301 https://$ALSO/x" ] || { echo "http://$ALSO answered '$also80', want a 301 to https://$ALSO/x"; exit 1; }
echo "  - https://$ALSO served; http://$ALSO redirects to its own HTTPS"

say "TLS 1.2 and 1.3 only"
if curl -fsSk $PIN --tlsv1.0 --tls-max 1.1 -o "$DISCARD" "https://$NAME:$TLS_PORT/" 2>/dev/null; then
  echo "TLS 1.1 was accepted"
  exit 1
fi
echo "  - TLS 1.1 refused"

say "the page and the API, anonymously, over HTTPS on $NAME:$TLS_PORT"
fetch "https://$NAME:$TLS_PORT/" >/dev/null
headers=$(curl -sSk $PIN -D - -o "$DISCARD" "https://$NAME:$TLS_PORT/")
echo "$headers" | grep -qi '^content-security-policy:' || { echo "no CSP header"; exit 1; }
# The inline stylesheet by its hash (web-csp.sh), and nothing inline besides.
csp=$(echo "$headers" | grep -i '^content-security-policy:')
echo "$csp" | grep -q "style-src 'self' 'sha256-" || { echo "CSP style-src has no stylesheet hash: $csp"; exit 1; }
if echo "$csp" | grep -q "unsafe-inline"; then echo "CSP still allows 'unsafe-inline': $csp"; exit 1; fi
echo "$headers" | grep -qi '^cross-origin-opener-policy: same-origin' || { echo "no COOP header"; exit 1; }
health=$(fetch "https://$NAME:$TLS_PORT/api/health")
echo "$health" | grep -q '"status":"ok"'          || { echo "health: $health"; exit 1; }
echo "$health" | grep -q '"prometheus":"ready"'   || { echo "Prometheus not ready: $health"; exit 1; }
echo "$health" | grep -q '"reachable":true'       || { echo "database unreachable: $health"; exit 1; }
echo "  - page 200 with its CSP and COOP, API ok, Prometheus ready, database reachable"

say "a path that is neither a file nor the page is a 404, not the page"
# The app routes in the hash, so "/" is the only address the page lives at.
# The old SPA fallback answered every unknown path with index.html and a 200.
for missing in /llms.txt /servers /no/such/file.js; do
  got=$(curl -sSk $PIN -o "$DISCARD" -w '%{http_code}' "https://$NAME:$TLS_PORT$missing")
  [ "$got" = "404" ] || { echo "$missing answered $got, want 404"; exit 1; }
done
echo "  - /llms.txt, /servers and a missing asset: 404"

say "every script and stylesheet the page loads is served, as what it is"
# A build that emits an index.html pointing at assets it did not produce - or
# an nginx that serves index.html for them - is a white screen that every
# check above passes. So fetch each asset index.html names and check the
# status AND the type: the SPA fallback answers 200 with text/html.
page=$(fetch "https://$NAME:$TLS_PORT/")
assets=$(echo "$page" | grep -oE '(src|href)="/assets/[^"]*\.(js|css)"' | sed 's/^[a-z]*="//; s/"$//' | sort -u)
[ -n "$assets" ] || { echo "index.html references no /assets/*.js or *.css at all"; exit 1; }
count=0
for asset in $assets; do
  got=$(curl -sSk $PIN -o "$DISCARD" -w '%{http_code} %{content_type}' "https://$NAME:$TLS_PORT$asset")
  case "$asset:$got" in
    *.js:"200 application/javascript"*|*.js:"200 text/javascript"*) ;;
    *.css:"200 text/css"*) ;;
    *) echo "$asset answered '$got'"; exit 1 ;;
  esac
  count=$((count + 1))
done
echo "  - $count asset(s), each 200 with a script or stylesheet type"

say "no version in the Server header, and no HSTS with an untrusted certificate"
server=$(echo "$headers" | tr -d '\r' | grep -i '^server:' || true)
[ "$(echo "$server" | tr 'A-Z' 'a-z')" = "server: nginx" ] || { echo "Server header: '$server'"; exit 1; }
# The smoke stack's certificate never names smoke.test as a trusted one does
# (self-signed, or a real one for another name), so HSTS must be off.
if echo "$headers" | grep -qi '^strict-transport-security:'; then
  echo "HSTS was sent with a certificate browsers do not trust for $NAME"
  exit 1
fi
echo "  - '$server'; no Strict-Transport-Security"

say "signed-in checks, from inside the api container"
# On stdin rather than copied in: the container's root filesystem is
# read-only, and `docker cp` cannot write into its /tmp tmpfs either.
dc exec -T -e SMOKE_WEB="https://$NAME" api python - < deploy/compose/smoke_probe.py

say "the TLS start-up script reported which certificate it serves"
# Either is correct: a settings volume holding web/tls/unidash.{crt,key}
# serves those (the script checks they are a pair), and one without - the
# smoke stack's fresh volume - gets the self-signed fallback. What must never
# happen is silence about it.
tls_log=$(dc logs web 2>&1 | grep "unidash-tls:" || true)
if echo "$tls_log" | grep -q "generating a SELF-SIGNED certificate"; then
  echo "  - self-signed fallback, and it says so"
elif echo "$tls_log" | grep -q "serving the mounted certificate"; then
  echo "  - the mounted certificate"
else
  echo "the web log says nothing about its certificate: $tls_log"
  exit 1
fi

say "the address allowlist: built from UNIDASH_ALLOWED_NETS, refuses nonsense"
allow=$(dc exec -T -e UNIDASH_ALLOWED_NETS="172.23.4.0/24 172.23.5.0/24" \
  -e UNIDASH_ALLOW_FILE=/tmp/allow.conf web sh -c \
  '/docker-entrypoint.d/41-unidash-allow.sh >/dev/null && cat /tmp/allow.conf')
echo "$allow" | grep -q '^allow 172.23.4.0/24;$' || { echo "allowlist: $allow"; exit 1; }
echo "$allow" | grep -q '^allow 172.23.5.0/24;$' || { echo "allowlist: $allow"; exit 1; }
echo "$allow" | grep -q '^deny all;$'            || { echo "allowlist: $allow"; exit 1; }
if dc exec -T -e 'UNIDASH_ALLOWED_NETS=10.0.0.0/8; deny none' -e UNIDASH_ALLOW_FILE=/tmp/bad.conf \
     web /docker-entrypoint.d/41-unidash-allow.sh >/dev/null 2>&1; then
  echo "allowlist accepted an entry that is not a network"
  exit 1
fi
echo "  - the two office networks, then deny all; junk refused"

say "the targets file is readable by the prometheus user"
dc exec -T prometheus cat /etc/prometheus/targets/servers.json | grep -q ci-probe
echo "  - yes"

say "the scheduler is running and has written its status file"
dc exec -T scheduler python deploy/scheduler.py --show | grep -q '"heartbeat"' \
  || { echo "no heartbeat in the scheduler's status file"; exit 1; }
echo "  - heartbeat present"

say "backup, recorded like a scheduled one"
dc --profile ops run --rm backup
status=$(dc exec -T scheduler python deploy/scheduler.py --show)
echo "$status" | tr -d ' \n' | grep -q '"backup":{[^}]*"last_exit_code":0' \
  || { echo "the backup is not recorded as a success: $status"; exit 1; }
listing=$(dc --profile ops run --rm --entrypoint sh backup -c 'ls /backups/*/')
echo "$listing" | grep -q 'settings.enc' || { echo "no encrypted settings archive in the run: $listing"; exit 1; }
if echo "$listing" | grep -qx 'settings'; then
  echo "plain settings were written beside the archive"
  exit 1
fi
echo "$listing" | grep -qx 'prometheus.tar.gz' || { echo "no TSDB snapshot in the run: $listing"; exit 1; }
echo "$listing" | grep -qx 'alertmanager' || { echo "no Alertmanager state in the run: $listing"; exit 1; }
echo "$status" | tr -d ' \n' | grep -q '"last_tsdb_ok":true' \
  || { echo "the status file does not record the TSDB as backed up: $status"; exit 1; }
echo "  - status file: backup exit 0; settings encrypted, TSDB and Alertmanager state in the run"

say "Prometheus scrapes the web front's status port"
# The first scrape can be up to one interval (30s) after start.
web_up=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  web_up=$(dc exec -T prometheus wget -qO- \
    'http://127.0.0.1:9090/api/v1/query?query=up%7Bjob%3D%22unidash_web%22%7D' 2>/dev/null || true)
  echo "$web_up" | grep -q '"value":\[[0-9.]*,"1"\]' && break
  sleep 5
done
echo "$web_up" | grep -q '"value":\[[0-9.]*,"1"\]' \
  || { echo "up{job=\"unidash_web\"} is not 1: $web_up"; exit 1; }
echo "  - up{job=\"unidash_web\"} = 1"

say "restore drill against that backup"
dc --profile ops run --rm drill

say "restore rehearsal: that backup's settings, inventory and database, and an API on them"
dc --profile ops run --rm rehearsal
dc exec -T scheduler python deploy/scheduler.py --show | tr -d ' \n' \
  | grep -q '"rehearsal":{[^}]*"last_exit_code":0' \
  || { echo "the rehearsal is not recorded as a success"; exit 1; }
echo "  - rehearsed, and recorded"

say "the history: plans, refuses while Prometheus runs, then puts the TSDB back"
dc --profile ops run --rm restore-history --latest --prometheus --alertmanager | grep -q "nothing changed" \
  || { echo "restore-history without --confirm did not stop at the plan"; exit 1; }
if dc --profile ops run --rm restore-history --latest --prometheus --alertmanager --confirm >/dev/null 2>&1; then
  echo "restore-history --confirm went ahead with Prometheus running"
  exit 1
fi
dc stop prometheus alertmanager
dc --profile ops run --rm restore-history --latest --prometheus --alertmanager --confirm
dc up -d --wait --wait-timeout 180 prometheus alertmanager
dc exec -T prometheus wget -qO- 'http://127.0.0.1:9090/api/v1/query?query=count(up)' | grep -q '"value"' \
  || { echo "Prometheus did not come back on the restored TSDB"; exit 1; }
echo "  - restored; Prometheus answers on it"

say "restore: plans by default, refuses while the API is up, then restores"
dc --profile ops run --rm restore --latest | grep -q "nothing changed" \
  || { echo "restore without --confirm did not stop at the plan"; exit 1; }
if dc --profile ops run --rm restore --latest --confirm >/dev/null 2>&1; then
  echo "restore --confirm went ahead with the API still running"
  exit 1
fi
dc stop api scheduler
dc --profile ops run --rm restore --latest --confirm
dc up -d --wait --wait-timeout 180
# The API may come back on a new address (the restore container can take its
# old one while it is stopped). nginx re-resolves every few seconds rather
# than once at start - which is what this proves - so allow it that long.
health=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  health=$(fetch "https://$NAME:$TLS_PORT/api/health" 2>/dev/null || true)
  echo "$health" | grep -q '"reachable":true' && break
  sleep 3
done
echo "$health" | grep -q '"reachable":true' \
  || { echo "after restore, web never reached the API again: $health"; exit 1; }
dc exec -T prometheus cat /etc/prometheus/targets/servers.json | grep -q ci-probe \
  || { echo "the restored inventory did not reach Prometheus"; exit 1; }
echo "  - restored; the API is back, the database reachable, the inventory intact"

echo
echo "SMOKE PASSED"
