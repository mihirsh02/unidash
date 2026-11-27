#!/bin/sh
# Installs or updates the UniDash agent on this Linux machine, from UniDash
# itself: the right package for the distribution (deb, rpm, apk, or the
# tar.gz for anything else) and the CPU (amd64, arm64, armv7), checked
# against UniDash's manifest before it is installed.
#
#   sudo sh install-agent.sh                  # announces to https://192.168.0.57
#   sudo sh install-agent.sh https://other    # another UniDash
#   sudo UNIDASH_CODE=<code> sh install-agent.sh   # with an enrolment code
#   UNIDASH_DOWNLOAD_ONLY=1 sh install-agent.sh    # fetch and check, install nothing
#
# No flags are needed: the package carries UniDash's address and turns
# activity on. A code is only for a machine UniDash cannot match by its own
# address (agent/README.md, Install). Re-running it updates the agent.
#
# TLS is verified against the UniDash Internal CA below, the one the agent
# itself carries (agent/unidash-ca.pem) - nothing is fetched unverified.
set -eu

URL=${1:-${UNIDASH_URL:-https://192.168.0.57}}
URL=${URL%/}
CODE=${UNIDASH_CODE:-}

ONLY=${UNIDASH_DOWNLOAD_ONLY:-}

die() { echo "install-agent: $*" >&2; exit 1; }
[ -n "$ONLY" ] || [ "$(id -u)" -eq 0 ] || die "run it as root (sudo sh $0)"

case $(uname -m) in
    x86_64 | amd64) ARCH=amd64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    armv7* | armv8l) ARCH=armv7 ;;
    *) die "no agent build for $(uname -m)" ;;
esac

if command -v dpkg >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then FMT=deb
elif command -v rpm >/dev/null 2>&1 && { command -v dnf || command -v yum || command -v zypper; } >/dev/null 2>&1; then FMT=rpm
elif command -v apk >/dev/null 2>&1; then FMT=apk
else FMT=tar
fi

# A bare Alpine has only BusyBox wget, which cannot be told which CA to trust.
if ! command -v curl >/dev/null 2>&1 && command -v apk >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    apk add -q --no-cache curl ca-certificates >/dev/null || true
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
cat >"$TMP/ca.pem" <<'CA'
-----BEGIN CERTIFICATE-----
MIIEVjCCAr6gAwIBAgIUB4NABlI7HEdy4i8uUuCUOYheE2UwDQYJKoZIhvcNAQEL
BQAwMTEcMBoGA1UEAwwTVW5pRGFzaCBJbnRlcm5hbCBDQTERMA8GA1UECgwIQ3Jp
bXNvbmkwHhcNMjYxMDAxMTE1NzA0WhcNMzYwOTI4MTE1NzA0WjAxMRwwGgYDVQQD
DBNVbmlEYXNoIEludGVybmFsIENBMREwDwYDVQQKDAhDcmltc29uaTCCAaIwDQYJ
KoZIhvcNAQEBBQADggGPADCCAYoCggGBALEOsM9dpO2H1GF0qQt+bvc0CzJ2YcZM
xUQx+5mAw3USDeF4uZVyqX1p2L13budmXQsIwFrBCV3QwIkRf4BRQc4MaPvnrd/P
LdosGbXBWwSYkjBs5wOMag/xAx6qqIzmFxvL4mjZeisV7tOoBBYJPQa5kB0IJtag
Dh5jxqDtoJnO2IvclRTOPFrUWAnLvNDFxiC+Acd2VeLtI9OjDUTlX+MDnsVNHaLk
vt2KSKEki8mmmFGB0LKOW2PCHy1J8yQFUuojdBY4Myb4tOBVe5xc4b/2XvR67omW
KdgiNnPOGrNBHS5E6GO9WEHQ36jWQiwNob06pFmPyvMYG4JZ8UNdYn2+cZP0pq4B
JrY9wJ5pPP7d2tH8y5zFo5uuyUjaDQf/53mlLivgNHZFfiPx9KjEsgriCmdGiVBZ
YzLiWAxYBE3EeSzkArIFKVGsHasZa8g0vfIJ6f1KoK8I32HzY5YI2jH9SHmeZazt
jZcUjOxc7GpE0F4DrUsoIyZdKR/hiSiNDwIDAQABo2YwZDAdBgNVHQ4EFgQU22dI
tQ5GHIjzLZXV+RH9F8yKEzAwHwYDVR0jBBgwFoAU22dItQ5GHIjzLZXV+RH9F8yK
EzAwEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMCAQYwDQYJKoZIhvcN
AQELBQADggGBACNxWFabcbL1YioWvLf0Z6XvU/YRUfuP8N2fflhH7HNzCWfyfHqx
QvHSsLG4RXlSNH0MUG0h0u1hOKmDn1wLDc8jnsbPn1MzkE9wcG+kIi2wyS2g+Dw9
9zI5OAjxjmueqHtBZhF+pOlij+Guba+jlpiigWa3/fD4fjP/DRzY3TO6WU9FufKZ
SdGWXsw2kzogvH4jVcp4PhnZCHeDXkwyyYVQM0wqDbpPYQBGmSvZkeloWlyn04K3
pdBk2111QSTry7JDR4PoUCgyJDmMrNakmcrgyNBV+wDAVei/osUayy/cnOh2/sj/
U9rubQbzz0T/AXRHDJnWx/7s1cBMMDkvyU2LsasRSJetb8sGh+PoskMDneAjrZJZ
WM7BBTsg7j2aeiYqi20n5jKZCfjuOhGnWPMl0NKDYco+E0db4ygaBHBmGdF2sXi6
rpl7/bVz53f1JBrQ+sDtHTvo8EjXsWH2cRYzriDVGQ1F+ZxX9rjqIdE+UwIqUgBM
oJbiDALyaPkD3A==
-----END CERTIFICATE-----
CA

fetch() { # url file
    if command -v curl >/dev/null 2>&1; then
        curl -fsS --cacert "$TMP/ca.pem" -o "$2" "$1"
    elif wget --help 2>&1 | grep -q -- --ca-certificate; then
        wget -q --ca-certificate="$TMP/ca.pem" -O "$2" "$1"
    else
        # BusyBox wget (a bare Alpine) cannot be told which CA to trust.
        die "needs curl or GNU wget (apk add curl / apt-get install curl)"
    fi
}

fetch "$URL/api/agent/updates/stable/manifest.txt" "$TMP/manifest.txt" ||
    die "cannot reach $URL - is the address right, and does this machine resolve and reach it?"
LINE=$(grep "^file unidash_agent [^ ]* linux-$ARCH-$FMT " "$TMP/manifest.txt" | head -1)
[ -n "$LINE" ] || die "UniDash offers no linux-$ARCH-$FMT package"
VERSION=$(echo "$LINE" | cut -d' ' -f3)
NAME=$(echo "$LINE" | cut -d' ' -f5)
SHA=$(echo "$LINE" | cut -d' ' -f6)

echo "install-agent: UniDash agent $VERSION, $NAME"
fetch "$URL/api/agent/updates/files/$NAME" "$TMP/$NAME"
[ "$(sha256sum "$TMP/$NAME" | cut -d' ' -f1)" = "$SHA" ] || die "$NAME does not match the manifest's checksum"
if [ -n "$ONLY" ]; then
    echo "install-agent: $NAME checked against the manifest; not installed (UNIDASH_DOWNLOAD_ONLY)"
    exit 0
fi

export UNIDASH_ENROLL_CODE="$CODE"   # read by the package's post-install
case $FMT in
    deb) DEBIAN_FRONTEND=noninteractive apt-get install -y "$TMP/$NAME" >/dev/null ;;
    rpm)
        if command -v dnf >/dev/null 2>&1; then dnf install -y "$TMP/$NAME" >/dev/null
        elif command -v yum >/dev/null 2>&1; then yum install -y "$TMP/$NAME" >/dev/null
        else zypper --non-interactive install --allow-unsigned-rpm "$TMP/$NAME" >/dev/null
        fi ;;
    apk) apk add --allow-untrusted "$TMP/$NAME" >/dev/null ;;
    tar)
        mkdir "$TMP/x" && tar -xzf "$TMP/$NAME" -C "$TMP/x"
        (cd "$TMP/x" && ./install.sh ${CODE:+--code "$CODE"}) ;;
esac
if [ -n "$CODE" ] && [ "$FMT" != tar ]; then
    unidash-agent install --code "$CODE" >/dev/null
fi

echo "install-agent: $(unidash-agent version) installed and running"
