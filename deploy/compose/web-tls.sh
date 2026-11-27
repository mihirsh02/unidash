#!/bin/sh
# Put a certificate where nginx expects one, before nginx starts.
#
# Installed as /docker-entrypoint.d/40-unidash-tls.sh: the nginx image runs
# every executable in that directory before starting, as root.
#
#   web/tls/unidash.crt + .key in the settings volume (mounted at /etc/nginx/certs)
#                                              -> served, after checking the
#                                                 two belong together
#   nothing mounted                            -> a SELF-SIGNED certificate for
#                                                 UNIDASH_HOSTNAME, valid 30 days,
#                                                 and a warning in the log
#
# The fallback exists so the stack starts before the real certificate does -
# obtaining one for unidash.crimsoni.com needs a Route 53 credential (see
# deploy/CERTIFICATE.md), and a stack that refuses to run until then cannot be
# tried at all. It is NOT a production state: every browser warns, and the log
# says so on every start. Thirty days, so a forgotten fallback expires loudly
# rather than becoming permanent.
#
# A certificate and key that do not match are refused outright. nginx would
# start and then fail every handshake, which looks like a network problem.
#
# The certificate is copied ONCE, here, at container start. A renewed
# certificate in the settings volume is not seen until `docker compose restart web`.
#
# Everything this and the other start-up scripts write goes under /run/unidash,
# never /etc/nginx: the container's root filesystem is read-only
# (docker-compose.yml, HARDENING) and /run is a tmpfs. So the copy of the
# private key lives in memory only, and is gone when the container stops.
#
# HSTS. Also decided here, because only here is it known what is being
# served: /run/unidash/unidash-hsts.conf gets a Strict-Transport-Security
# header when the mounted certificate names UNIDASH_HOSTNAME and was issued by
# someone other than itself, and is empty otherwise. Sending HSTS with the
# self-signed fallback, or with a certificate for another name, would make
# browsers refuse the site outright for a year instead of warning.

set -eu

SRC=/etc/nginx/certs
TLS=/run/unidash/tls
HOST="${UNIDASH_HOSTNAME:-unidash.crimsoni.com}"
ALSO="${UNIDASH_ALSO_SERVE:-}"
HSTS="${UNIDASH_HSTS_FILE:-/run/unidash/unidash-hsts.conf}"
mkdir -p "$TLS" "$(dirname "$HSTS")"
# Empty until proven otherwise, so every path below leaves a file nginx can include.
: > "$HSTS"

# Every name the site is served on must be in the certificate. An IPv4
# address goes in as IP:, anything else as DNS:.
is_ip() { echo "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; }
covers() {
  if is_ip "$1"; then
    openssl x509 -in "$TLS/cert.pem" -noout -checkip "$1" | grep -q "does match"
  else
    openssl x509 -in "$TLS/cert.pem" -noout -checkhost "$1" | grep -q "does match"
  fi
}

if [ -s "$SRC/unidash.crt" ] && [ -s "$SRC/unidash.key" ]; then
  cp "$SRC/unidash.crt" "$TLS/cert.pem"
  cp "$SRC/unidash.key" "$TLS/key.pem"
  cert_key=$(openssl x509 -in "$TLS/cert.pem" -noout -pubkey | openssl sha256)
  key_key=$(openssl pkey -in "$TLS/key.pem" -pubout | openssl sha256)
  if [ "$cert_key" != "$key_key" ]; then
    echo "unidash-tls: ERROR web/tls/unidash.crt and .key in the settings volume are not a pair" >&2
    exit 1
  fi
  for name in $HOST $ALSO; do
    if ! covers "$name"; then
      echo "unidash-tls: WARNING the mounted certificate does not name $name - browsers will refuse it" >&2
    fi
  done
  echo "unidash-tls: serving the mounted certificate, $(openssl x509 -in "$TLS/cert.pem" -noout -subject), expires $(openssl x509 -in "$TLS/cert.pem" -noout -enddate | cut -d= -f2)"
  # Self-signed: the certificate is its own issuer. A subject/issuer hash
  # comparison rather than a string one, so formatting cannot fool it.
  subject_hash=$(openssl x509 -in "$TLS/cert.pem" -noout -subject_hash)
  issuer_hash=$(openssl x509 -in "$TLS/cert.pem" -noout -issuer_hash)
  if [ "$subject_hash" = "$issuer_hash" ]; then
    echo "unidash-tls: no HSTS - the mounted certificate is self-signed"
  elif ! covers "$HOST"; then
    echo "unidash-tls: no HSTS - the mounted certificate does not name $HOST"
  else
    echo 'add_header Strict-Transport-Security "max-age=31536000" always;' > "$HSTS"
    echo "unidash-tls: HSTS on (max-age one year) for $HOST"
  fi
else
  echo "unidash-tls: WARNING no certificate in the settings volume (web/tls/unidash.crt + .key)." >&2
  echo "unidash-tls: WARNING generating a SELF-SIGNED certificate for $HOST, valid 30 days." >&2
  echo "unidash-tls: WARNING browsers will warn until a real one is mounted - see deploy/CERTIFICATE.md." >&2
  san="DNS:$HOST"
  for name in $ALSO; do
    if is_ip "$name"; then san="$san,IP:$name"; else san="$san,DNS:$name"; fi
  done
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
    -subj "/CN=$HOST" -addext "subjectAltName=$san" \
    -keyout "$TLS/key.pem" -out "$TLS/cert.pem" 2>/dev/null
fi

chmod 600 "$TLS/key.pem"
