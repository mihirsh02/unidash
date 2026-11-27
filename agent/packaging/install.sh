#!/bin/sh
# Installer for any Linux without deb/rpm/apk. Offline: everything is in this folder.
#   sudo ./install.sh --api-url https://unidash.internal --code <enrolment code> [--ca-cert ca.pem]
#   sudo ./install.sh uninstall
set -e
cd "$(dirname "$0")"
if [ "$1" = "uninstall" ]; then
    exec /usr/local/bin/unidash-agent uninstall
fi
exec ./unidash-agent install "$@"
