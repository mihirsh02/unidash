#!/bin/sh
# Only on a real removal: deb passes "remove"/"purge", rpm passes 0, apk runs
# this script only for removal. An upgrade keeps the service running.
case "$1" in
    upgrade|1|2) exit 0 ;;
esac
/usr/local/bin/unidash-agent stop 2>/dev/null || true
/usr/local/bin/unidash-agent uninstall 2>/dev/null || true
