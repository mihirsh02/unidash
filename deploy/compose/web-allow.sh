#!/bin/sh
# Turn UNIDASH_ALLOWED_NETS into nginx allow/deny rules, before nginx starts.
#
# Installed as /docker-entrypoint.d/41-unidash-allow.sh. nginx cannot read a
# list from the environment itself, so this writes /run/unidash/unidash-allow.conf
# (the root filesystem is read-only; /run is a tmpfs) and both server blocks
# include it.
#
#   unset       the default, 172.23.4.0/24 172.23.5.0/24 - the two office
#               networks UniDash is served to
#   "a b c"     exactly those networks, space-separated
#   ""          no address restriction at all (the smoke test, which connects
#               from wherever the CI runner puts it)
#
# Loopback is always allowed when anything is restricted, because the
# container's own healthcheck asks from inside it.
#
# Each entry must look like an address or a CIDR - digits, hex, dots, colons
# and one slash. Anything else is refused and the container does not start: a
# typo here would otherwise be a line of nginx config, and a syntax error is
# the good outcome of that.
#
# The addresses nginx sees are the real clients' ONLY when Docker preserves the
# source address - the default on Linux with iptables. Rootless Docker and some
# userland-proxy setups rewrite it to the bridge gateway, and then every client
# looks the same: either all allowed or all refused. Check `docker compose logs
# web` shows real client addresses before relying on this.
#
# BEHIND A LOAD BALANCER (UNIDASH_TRUSTED_PROXIES). A proxy in front - an AWS
# Application Load Balancer, say - makes ITS address the one nginx sees. List
# the proxy's addresses (its subnets, space-separated) and nginx takes the
# client from the X-Forwarded-For that proxy appends, but only on connections
# that really come from one of those addresses; anyone else's header is
# ignored. The real client then flows through everything: this allowlist, the
# access log, and the API (nginx still hands the API exactly one address, as
# before). Empty, the default: no proxy is trusted - right when clients
# connect straight to this container or through a TCP pass-through balancer
# (an NLB with client IP preservation), which needs no header at all.

set -eu

OUT="${UNIDASH_ALLOW_FILE:-/run/unidash/unidash-allow.conf}"
NETS="${UNIDASH_ALLOWED_NETS-172.23.4.0/24 172.23.5.0/24}"
PROXIES="${UNIDASH_TRUSTED_PROXIES-}"
mkdir -p "$(dirname "$OUT")"

# One rule for both lists: an address or a CIDR, nothing that could be read
# as more nginx configuration.
check_net() {
  case "$1" in
    */*/*|*[!0-9a-fA-F:./]*)
      echo "unidash-allow: ERROR '$1' in $2 is not an address or a CIDR" >&2
      rm -f "$tmp"
      exit 1
      ;;
  esac
}

tmp="$OUT.tmp"
{
  echo "# Generated at container start from UNIDASH_ALLOWED_NETS and"
  echo "# UNIDASH_TRUSTED_PROXIES - do not edit."
  for proxy in $PROXIES; do
    check_net "$proxy" UNIDASH_TRUSTED_PROXIES
    echo "set_real_ip_from $proxy;"
  done
  if [ -n "$(echo "$PROXIES" | tr -d ' ')" ]; then
    echo "real_ip_header X-Forwarded-For;"
    # The rightmost address not in the trusted list: what the balancer saw,
    # not whatever the client wrote at the front of the header.
    echo "real_ip_recursive on;"
  fi
  if [ -z "$(echo "$NETS" | tr -d ' ')" ]; then
    echo "# Empty: no address restriction."
  else
    for net in $NETS; do
      check_net "$net" UNIDASH_ALLOWED_NETS
      echo "allow $net;"
    done
    echo "allow 127.0.0.1;"
    echo "allow ::1;"
    echo "deny all;"
  fi
} > "$tmp"
mv "$tmp" "$OUT"

echo "unidash-allow: $(grep -c '^allow' "$OUT") allow rule(s) from UNIDASH_ALLOWED_NETS='${NETS}'"
if [ -n "$(echo "$PROXIES" | tr -d ' ')" ]; then
  echo "unidash-allow: client addresses taken from X-Forwarded-For when the connection comes from UNIDASH_TRUSTED_PROXIES='${PROXIES}'"
fi
