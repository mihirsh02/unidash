#!/bin/sh
# Registers the service (systemd, OpenRC or SysV) and starts it. Settings can
# be passed through the environment on first install:
#   sudo UNIDASH_API_URL=https://unidash.internal UNIDASH_ENROLL_CODE=... apt install ./unidash-agent.deb
# or later with: sudo unidash-agent install --api-url ... --code ...
set -e
set --
[ -n "$UNIDASH_API_URL" ] && set -- "$@" --api-url "$UNIDASH_API_URL"
[ -n "$UNIDASH_ENROLL_CODE" ] && set -- "$@" --code "$UNIDASH_ENROLL_CODE"
[ -n "$UNIDASH_CA_CERT" ] && set -- "$@" --ca-cert "$UNIDASH_CA_CERT"
[ -n "$UNIDASH_UPDATE_URL" ] && set -- "$@" --update-url "$UNIDASH_UPDATE_URL"
[ -n "$UNIDASH_UPDATE_KEY" ] && set -- "$@" --update-key "$UNIDASH_UPDATE_KEY"
[ -n "$UNIDASH_WATCH_WEBHOOK" ] && set -- "$@" --watch-webhook "$UNIDASH_WATCH_WEBHOOK"
/usr/local/bin/unidash-agent install "$@"
# install starts the service, which does nothing to one already running: on an
# upgrade (a self-update included) the old binary would keep running. Restart
# it, so the new one is what serves.
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl restart unidash-agent || true
elif command -v rc-service >/dev/null 2>&1; then
    rc-service unidash-agent restart || true
elif command -v service >/dev/null 2>&1; then
    service unidash-agent restart || true
fi
if [ ! -s /etc/unidash/agent.json ] || ! grep -q api_url /etc/unidash/agent.json; then
    echo "unidash-agent: serving metrics; to announce to UniDash run:"
    echo "  sudo unidash-agent install --api-url https://<unidash> --code <enrolment code>"
fi
