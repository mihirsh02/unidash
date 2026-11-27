#!/usr/bin/env bash
# Writes certs/unidash.key and certs/unidash.crt: a self-signed TLS certificate
# for the dev and preview servers (vite.config.js picks it up when present).
#
# It covers localhost, the `unidash` hosts entry and every address passed as
# an argument, so the same certificate works on the machine itself and from
# the LAN. Trust it once in the OS store (Windows, elevated):
#
#   Import-Certificate -FilePath certs\unidash.crt -CertStoreLocation Cert:\LocalMachine\Root
#
# This is for the dev and preview servers only. The container stack does not
# read certs/ - its certificate lives in the `settings` volume, so that
# deleting a folder on the host cannot take the site down. To try this
# certificate in the stack anyway, copy it in:
#
#   docker compose run --rm -T settings put web/tls/unidash.crt < certs/unidash.crt
#   docker compose run --rm -T settings put web/tls/unidash.key < certs/unidash.key
#   docker compose restart web
#
# Usage:  deploy/make-local-cert.sh 192.168.1.7 172.23.4.109
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p certs
{
  printf '[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n'
  printf '[dn]\nCN = UniDash local\nO = UniDash\n'
  printf '[v3]\nbasicConstraints = CA:FALSE\nkeyUsage = digitalSignature, keyEncipherment\n'
  printf 'extendedKeyUsage = serverAuth\nsubjectAltName = @alt\n[alt]\n'
  printf 'DNS.1 = localhost\nDNS.2 = unidash\nDNS.3 = unidash.internal\nIP.1 = 127.0.0.1\n'
  i=2; for ip in "$@"; do printf 'IP.%d = %s\n' "$i" "$ip"; i=$((i+1)); done
} > certs/openssl.cnf
openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
  -keyout certs/unidash.key -out certs/unidash.crt -config certs/openssl.cnf
openssl x509 -in certs/unidash.crt -noout -subject -dates -ext subjectAltName
