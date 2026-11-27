#!/bin/sh
# Pin the addresses UniDash answers on. Installed in the web image as
# /docker-entrypoint.d/42-unidash-host.sh, run by nginx's entrypoint at start.
#
#   UNIDASH_HOSTNAME   (default unidash.crimsoni.com) the main URL
#   UNIDASH_ALSO_SERVE (default empty) further names or IPv4 addresses the
#                      site is served on as well, space-separated - e.g. the
#                      host's own IP for machines that cannot resolve the name
#
# Anything else that reaches this container - an old name like https://unidash/,
# localhost, another address of the host - is redirected to the main URL rather
# than served. A short, fixed list means every URL people use is one the
# certificate covers and one somebody chose.
#
# Writes /run/unidash/unidash-hosts.map (a tmpfs: the root filesystem is
# read-only), which nginx.conf includes at http level:
#
#   map $host $unidash_target { default "<main>"; "<main>" "<main>"; "<extra>" "<extra>"; }
#
# so each server block redirects to https://$unidash_target whenever $host is
# not already one of them.
set -eu

OUT="${UNIDASH_HOSTS_FILE:-/run/unidash/unidash-hosts.map}"
mkdir -p "$(dirname "$OUT")"
lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }
MAIN=$(lower "${UNIDASH_HOSTNAME:-unidash.crimsoni.com}")
EXTRA=$(lower "${UNIDASH_ALSO_SERVE:-}")

# A DNS name or an IPv4 address: letters, digits, dots and hyphens. Refused
# rather than escaped, because it is written into nginx configuration.
check() {
  case "$1" in
    ""|*[!a-z0-9.-]*|.*|*..*|*.)
      echo "unidash-host: ERROR '$1' is not a DNS name or an IPv4 address ($2)" >&2
      exit 1
      ;;
  esac
}
check "$MAIN" UNIDASH_HOSTNAME
for h in $EXTRA; do check "$h" UNIDASH_ALSO_SERVE; done

tmp="$OUT.tmp"
{
  echo "# Generated at container start from UNIDASH_HOSTNAME and UNIDASH_ALSO_SERVE - do not edit."
  echo "map \$host \$unidash_target {"
  echo "    default \"$MAIN\";"
  echo "    \"$MAIN\" \"$MAIN\";"
  for h in $EXTRA; do
    [ "$h" = "$MAIN" ] || echo "    \"$h\" \"$h\";"
  done
  echo "}"
} > "$tmp"
mv "$tmp" "$OUT"

urls="https://$MAIN/"
for h in $EXTRA; do [ "$h" = "$MAIN" ] || urls="$urls https://$h/"; done
echo "unidash-host: serving $urls - every other name redirects to https://$MAIN/"
