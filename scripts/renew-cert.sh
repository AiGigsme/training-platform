#!/bin/zsh
# Renew the Tailscale/Let's Encrypt HTTPS cert when it's within 30 days of expiry,
# then kick the server LaunchAgent so it reloads the new cert. Run weekly by launchd.
set -u
TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
CD="$HOME/training-platform/certs"
NAME=mackbooks-macbook-pro.tailcd7014.ts.net
LOG="$CD/renew.log"

# Still valid for >30 days? Nothing to do (avoids hammering Let's Encrypt).
if [ -f "$CD/ts.crt" ] && /opt/homebrew/bin/openssl x509 -checkend $((30*86400)) -noout -in "$CD/ts.crt" >/dev/null 2>&1; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') cert valid >30d — skip" >> "$LOG"
  exit 0
fi

echo "$(date '+%Y-%m-%d %H:%M:%S') renewing cert…" >> "$LOG"
if "$TS" cert --cert-file "$CD/ts.crt" --key-file "$CD/ts.key" "$NAME" >> "$LOG" 2>&1; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') renewed — reloading server" >> "$LOG"
  /bin/launchctl kickstart -k "gui/$(id -u)/com.trainingplatform.server" >> "$LOG" 2>&1
else
  echo "$(date '+%Y-%m-%d %H:%M:%S') renewal FAILED (is Tailscale running?)" >> "$LOG"
fi
