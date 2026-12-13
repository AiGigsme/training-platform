#!/bin/sh
# Mint a LOCALLY TRUSTED TLS cert for this host with mkcert, so students on
# your LAN get no browser warning (mkcert's root CA must be trusted on each
# student's device — see README "Trusted cert on your LAN").
#
#   brew install mkcert   (or your distro's package; https://github.com/FiloSottile/mkcert)
#   scripts/make-local-cert.sh [extra hostnames/IPs…]
#
# Writes certs/cert.pem + certs/key.pem (the self-signed fallback pair).
# NOTE: if certs/ts.crt exists and is unexpired, the server prefers the
# Tailscale cert over these files (see pickCert in server.js) — remove or
# rename ts.crt/ts.key to use the mkcert pair instead.
#
# Extra names: any arguments are added to the SAN list, e.g.
#   scripts/make-local-cert.sh my-mac.tailXXXX.ts.net 192.168.1.50
set -eu

command -v mkcert >/dev/null 2>&1 || {
  echo "mkcert not found. Install it first, e.g.:  brew install mkcert" >&2
  exit 1
}

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CD="${TP_CERT_DIR:-$SCRIPT_DIR/certs}"
mkdir -p "$CD"

# Trust the local CA on THIS machine (one-time; per-device trust for students
# is a separate step — mkcert prints the CA location to share).
mkcert -install

# SAN list: localhost + this host's name and LAN addresses (+ extra args).
NAMES="localhost 127.0.0.1 $(hostname)"
if command -v ipconfig >/dev/null 2>&1; then
  for iface in en0 en1 en2; do
    ip=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
    [ -n "$ip" ] && NAMES="$NAMES $ip"
  done
fi
if command -v hostname >/dev/null 2>&1; then
  for ip in $(hostname -I 2>/dev/null || true); do
    NAMES="$NAMES $ip"
  done
fi
NAMES="$NAMES $*"
# De-duplicate, keep order. Word-splitting below is intentional.
UNIQUE=$(printf '%s\n' $NAMES | awk '!seen[$0]++' | tr '\n' ' ')

echo "Minting cert for: $UNIQUE"
# shellcheck disable=SC2086  # intentional word-splitting of the SAN list
mkcert -cert-file "$CD/cert.pem" -key-file "$CD/key.pem" $UNIQUE

echo ""
echo "Wrote $CD/cert.pem + key.pem."
echo "Restart the server to use it (launchctl kickstart / systemctl restart training-platform)."
echo "Students still need to trust this machine's mkcert CA once — see README."
