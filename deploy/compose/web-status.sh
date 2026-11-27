#!/bin/sh
# Facts about this start of the web front, for its status port to report.
#
# Installed as /docker-entrypoint.d/43-unidash-status.sh: the nginx image runs
# every executable in that directory before starting nginx, in name order, so
# this runs after web-tls.sh has put the certificate in place.
#
# Writes /run/unidash/unidash-status.map (a tmpfs: the root filesystem is
# read-only), which nginx.conf includes at http level and the port-8081
# /metrics body reads:
#
#   $unidash_started        when this container started nginx, Unix time.
#                           Published as process_start_time_seconds, the name
#                           Prometheus and Alertmanager use for theirs, so
#                           UniDashServiceRestarting counts the web front's
#                           restarts the same way. nginx has no variable for
#                           its own start; the entrypoint running is that
#                           start, since the container is nginx and nothing
#                           else.
#   $unidash_tls_not_after  when the certificate being served expires (its
#                           notAfter), Unix time; NaN if it cannot be read.
#   $unidash_tls_source     `mounted` - the one from the settings volume - or
#                           `generated`, web-tls.sh's 30-day self-signed
#                           fallback. Published together as
#                           unidash_tls_certificate_expiry_timestamp_seconds.
#
# Why the certificate's expiry is read HERE and not by the API: this is the
# only place that knows what nginx actually serves. web-tls.sh copies the
# certificate once, at start, so the file in the settings volume can be newer
# than the one in use until `docker compose restart web` - an expiry read from
# the volume would say "renewed" while browsers still get the old one. And the
# API would need web/tls mounted to read it, the directory that also holds the
# private key, which nothing but nginx has any business opening. No new
# container, no new dependency: openssl is already in this image for
# web-tls.sh, and Prometheus already scrapes this port.
#
# A map keyed on $pid with only a default: the value is a constant, and a map
# is the one http-level way to give nginx a variable holding one.

set -eu

OUT="${UNIDASH_STATUS_MAP:-/run/unidash/unidash-status.map}"
CERT="${UNIDASH_STATUS_CERT:-/run/unidash/tls/cert.pem}"
MOUNTED="${UNIDASH_STATUS_MOUNTED_CERT:-/etc/nginx/certs/unidash.crt}"
mkdir -p "$(dirname "$OUT")"

started=$(date +%s)

# notAfter in ISO 8601 (OpenSSL 3), which busybox's date can read back:
# "notAfter=2027-10-25 14:29:52Z" -> 1824474592. Anything unreadable is NaN,
# which a rule's comparison never matches, rather than a stop: a status
# figure must not keep the site from starting.
not_after=NaN
if end=$(openssl x509 -in "$CERT" -noout -enddate -dateopt iso_8601 2>/dev/null); then
  end=${end#notAfter=}
  end=${end%Z}
  not_after=$(date -u -d "$end" +%s 2>/dev/null) || not_after=NaN
fi
if [ "$not_after" = NaN ]; then
  echo "unidash-status: WARNING could not read the expiry of $CERT" >&2
fi

# web-tls.sh copies a mounted certificate over byte for byte, and makes one of
# its own only when none is mounted.
cert_source=generated
if [ -s "$MOUNTED" ] && cmp -s "$MOUNTED" "$CERT"; then
  cert_source=mounted
fi

{
  echo "# Written by 43-unidash-status.sh at container start."
  echo "map \$pid \$unidash_started { default $started; }"
  echo "map \$pid \$unidash_tls_not_after { default $not_after; }"
  echo "map \$pid \$unidash_tls_source { default $cert_source; }"
} > "$OUT"
