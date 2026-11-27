#!/bin/bash
# Builds the offline installers into dist/linux and dist/windows, and the
# signed dist/manifest.txt that tells agents about them. The installers are
# also the updates: the UniDash API image carries this dist/ (Jenkins builds
# it on every deploy) and agents run the installer for their platform silently.
#
#   ./build.sh [version] [part]
#     version  defaults to the VERSION file - bump it to roll an agent out;
#              UniDash offers whatever version the deployed image carries
#     part     all (default) | binaries | setup | wizards | manifest
#              binaries: tests, Linux packages, Windows exes (Go, nfpm, go-winres)
#              setup:    the Inno setup wizards, then the signed manifest (ISCC, openssl)
#              wizards, manifest: setup's two halves - Jenkins' Inno Setup
#              container has no openssl, so it runs wizards and the Go
#              container runs manifest. On a PC with everything, `all`.
#
# Needs Go, nfpm, go-winres, Inno Setup 6 and openssl:
#   go install github.com/goreleaser/nfpm/v2/cmd/nfpm@latest
#   go install github.com/tc-hib/go-winres@latest
# ISCC is found in the usual Windows places, or named by $ISCC (Jenkins: the
# innosetup container's `iscc`). The manifest is signed with
# $UNIDASH_UPDATE_SIGNING_KEY (default ~/.unidash/update-signing-key.pem), the
# private half of update-key.pem; without it agents will not take the build.
set -euo pipefail
cd "$(dirname "$0")"
VERSION=${1:-$(tr -d ' \r\n' <VERSION)}
PART=${2:-all}
export VERSION
SIGNING_KEY=${UNIDASH_UPDATE_SIGNING_KEY:-$HOME/.unidash/update-signing-key.pem}
# UNIDASH_API_URL: the dashboard's address, built in as the default --api-url
# (Jenkins sets it), so an install from these packages needs no flags.
LDFLAGS="-s -w -X main.version=$VERSION -X main.builtinAPIURL=${UNIDASH_API_URL:-}"
# The manifest's file lines, kept between the two parts.
ENTRIES=dist/.entries

build() { # goos goarch [goarm] out
    CGO_ENABLED=0 GOOS=$1 GOARCH=$2 GOARM=${3:-} go build -trimpath -ldflags "$LDFLAGS" -o "$4" .
}

# entry <platform>-<format> <file under dist/>
entry() {
    echo "file unidash_agent $VERSION $1 $(basename "$2") $(sha256sum "dist/$2" | cut -d' ' -f1)" >>"$ENTRIES"
}

binaries() {
    rm -rf dist && mkdir -p dist/linux dist/windows dist/.bin
    touch dist/.keep # see .gitignore
    : >"$ENTRIES"
    go test ./...

    # Linux: deb, rpm, apk and a tar.gz for everything else.
    for t in amd64:amd64: arm64:arm64: arm:arm7:7; do
        IFS=: read -r goarch pkgarch goarm <<<"$t"
        plat=linux-$goarch; [ "$goarch" = arm ] && plat=linux-armv7
        bin=dist/.bin/unidash-agent-$plat
        build linux "$goarch" "$goarm" "$bin"
        # nfpm does not expand variables in file paths; fill them in first.
        sed -e "s|\${BIN}|$bin|; s|\${ARCH}|$pkgarch|; s|\${VERSION}|$VERSION|" packaging/nfpm.yaml > dist/nfpm.yaml
        for fmt in deb rpm apk; do
            f=linux/unidash-agent-$VERSION-$plat.$fmt
            nfpm package -f dist/nfpm.yaml -p "$fmt" -t "dist/$f" >/dev/null
            entry "$plat-$fmt" "$f"
        done
        rm dist/nfpm.yaml
        tgz=unidash-agent-$VERSION-$plat
        mkdir -p "dist/$tgz"
        cp "$bin" "dist/$tgz/unidash-agent"
        cp packaging/install.sh "dist/$tgz/"
        tar -C dist -czf "dist/linux/$tgz.tar.gz" "$tgz"
        rm -rf "dist/${tgz:?}"
        entry "$plat-tar" "linux/$tgz.tar.gz"
    done

    # Windows: the exes the setup wizard installs. UniDash's mark
    # (packaging/icon, rendered from UniDash's public/favicon.svg) and version
    # details are linked in from a .syso Go picks up by name.
    winver=$(echo "$VERSION" | tr -c '0-9.\n' '.' | awk -F. '{printf "%d.%d.%d.%d", $1, $2, $3, $4}')
    go-winres simply --arch amd64,arm64 --out rsrc --icon packaging/icon/unidash.png --manifest cli \
        --product-name "UniDash agent" --file-description "UniDash agent" --copyright "Crimsoni" \
        --original-filename unidash-agent.exe --file-version "$winver" --product-version "$winver"
    for goarch in amd64 arm64; do
        build windows "$goarch" "" "dist/.bin/unidash-agent-windows-$goarch.exe"
    done
    rm -f rsrc_windows_*.syso
}

setup() {
    # Setup wizards (Inno Setup 6: winget install JRSoftware.InnoSetup).
    local iscc=${ISCC:-}
    if [ -z "$iscc" ]; then
        iscc=$(ls "${LOCALAPPDATA:-/nonexistent}/Programs/Inno Setup 6/ISCC.exe" "/c/Program Files (x86)/Inno Setup 6/ISCC.exe" 2>/dev/null | head -1 || true)
    fi
    [ -n "$iscc" ] || { echo "Inno Setup not found (set ISCC)" >&2; exit 1; }
    for goarch in amd64 arm64; do
        "$iscc" -Q "-DAppVersion=$VERSION" "-DArch=$goarch" "-DApiUrl=${UNIDASH_API_URL:-}" packaging/setup.iss
        entry "windows-$goarch-setup" "windows/unidash-agent-setup-$VERSION-windows-$goarch.exe"
    done
    rm -rf dist/.bin
}

manifest() {
    # The signed manifest agents update from.
    { echo "serial $(date +%s)"; echo "channel stable"; cat "$ENTRIES"; } >dist/manifest.txt
    rm "$ENTRIES"
    if [ -f "$SIGNING_KEY" ]; then
        cmp -s <(openssl pkey -in "$SIGNING_KEY" -pubout) update-key.pem ||
            { echo "signing key does not match update-key.pem" >&2; exit 1; }
        openssl dgst -sha256 -sign "$SIGNING_KEY" -out dist/manifest.txt.sig dist/manifest.txt
        openssl dgst -sha256 -verify update-key.pem -signature dist/manifest.txt.sig dist/manifest.txt >/dev/null
    else
        echo "no signing key at $SIGNING_KEY: manifest left unsigned, agents will not update" >&2
    fi
    ls -laR dist
}

case "$PART" in
    all) binaries; setup; manifest ;;
    binaries) binaries ;;
    setup) setup; manifest ;;
    wizards) setup ;;
    manifest) manifest ;;
    *) echo "part must be all, binaries, setup, wizards or manifest" >&2; exit 2 ;;
esac
