#!/bin/sh
# Renew the Tailscale/Let's Encrypt HTTPS cert when it's within 30 days of expiry,
# then restart the server service so it reloads the new cert. Scheduled weekly by
# launchd (macOS, scripts/launchd/) or a systemd timer (Linux, scripts/systemd/).
#
# Configuration (environment variables; all optional except TP_DOMAIN):
#   TP_DOMAIN        tailnet hostname the cert is issued for (e.g. my-mac.tailXXXX.ts.net)
#   TP_CERT_DIR      cert directory (default: <repo>/certs, i.e. next to this script's parent)
#   TAILSCALE_BIN    tailscale CLI path (default: /Applications/Tailscale.app/Contents/MacOS/Tailscale;
#                    on Linux the script falls back to `tailscale` on PATH when the app path is absent)
#   TP_LAUNCH_LABEL  service to restart after renewal (default: com.trainingplatform.server,
#                    the launchd label; on Linux set this to the systemd unit name,
#                    e.g. training-platform.service)
#
# Per-machine values that should not be committed can live in certs/renew.env
# (gitignored):  cp scripts/renew.env.example certs/renew.env  # then edit
set -u

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CD="${TP_CERT_DIR:-$SCRIPT_DIR/certs}"
mkdir -p "$CD"
LOG="$CD/renew.log"

# Optional per-machine overrides (never committed; certs/ is gitignored).
if [ -f "$CD/renew.env" ]; then
  set -a
  . "$CD/renew.env"
  set +a
fi

NAME="${TP_DOMAIN:-}"
if [ -z "$NAME" ]; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') TP_DOMAIN not set (environment or certs/renew.env) — skipping renewal" >> "$LOG"
  exit 0
fi

TS="${TAILSCALE_BIN:-/Applications/Tailscale.app/Contents/MacOS/Tailscale}"
if [ ! -x "$TS" ]; then
  TS="$(command -v tailscale || true)"
fi
LABEL="${TP_LAUNCH_LABEL:-com.trainingplatform.server}"

# Still valid for >30 days? Nothing to do (avoids hammering Let's Encrypt).
if [ -f "$CD/ts.crt" ] && openssl x509 -checkend $((30 * 86400)) -noout -in "$CD/ts.crt" >/dev/null 2>&1; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') cert valid >30d — skip" >> "$LOG"
  exit 0
fi

echo "$(date '+%Y-%m-%d %H:%M:%S') renewing cert…" >> "$LOG"
if [ -n "$TS" ] && "$TS" cert --cert-file "$CD/ts.crt" --key-file "$CD/ts.key" "$NAME" >> "$LOG" 2>&1; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') renewed — reloading server" >> "$LOG"
  if command -v launchctl >/dev/null 2>&1; then
    /bin/launchctl kickstart -k "gui/$(id -u)/$LABEL" >> "$LOG" 2>&1
  elif command -v systemctl >/dev/null 2>&1; then
    # Linux/systemd. try-restart is a no-op when the unit is not running.
    # Needs permission for whoever runs this script (root via the timer unit works).
    systemctl try-restart "$LABEL" >> "$LOG" 2>&1
  fi
else
  echo "$(date '+%Y-%m-%d %H:%M:%S') renewal FAILED (is Tailscale running?)" >> "$LOG"
fi
