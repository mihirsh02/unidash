#!/bin/sh
# The inline stylesheet's hash, for the Content-Security-Policy.
#
# Installed as /docker-entrypoint.d/44-unidash-csp.sh: the nginx image runs
# every executable in that directory before starting nginx, in name order.
#
# The build folds the whole stylesheet into index.html as one <style> block
# (vite.config.js, inlineCss) - it saves a render-blocking request on every
# load - and a policy without 'unsafe-inline' refuses an inline <style>
# unless its hash is listed. The build writes that hash to csp-hashes.json
# beside index.html (`{"style-src": ["sha256-..."]}`), and this makes it an
# nginx variable:
#
#   map $pid $unidash_style_hashes { default "'sha256-...'"; }
#
# in /run/unidash/unidash-csp.map (the root filesystem is read-only; /run is
# a tmpfs, beside the other files the web scripts write), which nginx.conf includes at http level and
# names in every Content-Security-Policy it sends:
#
#   style-src 'self' $unidash_style_hashes
#
# Read at start rather than written into nginx.conf at build time, because
# the config is copied into the image before the dashboard is built into it,
# and the hash changes with every stylesheet change - the one file that has
# to agree with index.html is the one written beside it.
#
# No manifest, or one this cannot read, stops the container: without the
# hash every browser refuses the page's styles, and a site that answers with
# an unstyled page looks up to a healthcheck and broken to everybody else.
# 'unsafe-inline' is never the fallback.
#
#   UNIDASH_CSP_MANIFEST  (default /usr/share/nginx/html/csp-hashes.json)
#   UNIDASH_CSP_MAP       (default /run/unidash/unidash-csp.map)

set -eu

MANIFEST="${UNIDASH_CSP_MANIFEST:-/usr/share/nginx/html/csp-hashes.json}"
OUT="${UNIDASH_CSP_MAP:-/run/unidash/unidash-csp.map}"

if [ ! -r "$MANIFEST" ]; then
  echo "unidash-csp: ERROR $MANIFEST is missing - the build writes it beside index.html" >&2
  exit 1
fi
if ! grep -q '"style-src"' "$MANIFEST"; then
  echo "unidash-csp: ERROR $MANIFEST has no \"style-src\" list" >&2
  exit 1
fi

# Each hash is a quoted string in the list. Checked character by character
# before it is written into nginx configuration: base64 of 32 bytes is 43
# characters and one '='.
sources=""
count=0
for h in $(grep -o '"sha256-[^"]*"' "$MANIFEST" | tr -d '"'); do
  digest=${h#sha256-}
  case "$digest" in
    *[!A-Za-z0-9+/=]*)
      echo "unidash-csp: ERROR '$h' in $MANIFEST is not a sha256 source" >&2
      exit 1
      ;;
  esac
  if [ "${#digest}" -ne 44 ]; then
    echo "unidash-csp: ERROR '$h' in $MANIFEST is not a sha256 source" >&2
    exit 1
  fi
  sources="$sources '$h'"
  count=$((count + 1))
done
sources=${sources# }

mkdir -p "$(dirname "$OUT")"
tmp="$OUT.tmp"
{
  echo "# Written by 44-unidash-csp.sh at container start from $MANIFEST - do not edit."
  echo "map \$pid \$unidash_style_hashes { default \"$sources\"; }"
} > "$tmp"
mv "$tmp" "$OUT"

echo "unidash-csp: style-src allows $count inline stylesheet(s) by hash, and no 'unsafe-inline'"
