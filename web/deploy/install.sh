#!/bin/bash
# One-time setup of the TV web remote on the home server. Safe to run again.
set -euo pipefail
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin

echo "== prerequisites"
if [ ! -f ~/.ssh/id_ed25519 ]; then
  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  ssh-keygen -q -t ed25519 -N "" -C "tvremote@homeserver" -f ~/.ssh/id_ed25519
fi
brew list --formula scrcpy >/dev/null 2>&1 || brew install scrcpy
brew list --cask android-platform-tools >/dev/null 2>&1 || brew install --cask android-platform-tools
echo "public key (must be in the Pi's /root/.ssh/authorized_keys):"
cat ~/.ssh/id_ed25519.pub

echo "== service"
cd "$HOME/tvremote"
npm ci --omit=dev --no-audit --no-fund --silent
mkdir -p "$HOME/Library/Logs"
PLIST="$HOME/Library/LaunchAgents/com.palmhome.tvremote.plist"
if [ -n "${TVR_PI_HOST:-}" ]; then echo "TVR_PI_HOST=$TVR_PI_HOST" > .env; fi
[ -f .env ] || echo "note: no .env, using the Pi name 'tvbox' (set TVR_PI_HOST=<ip> when running this to change it)"
NODE=$(command -v node)
sed -e "s|__HOME__|$HOME|g" -e "s|__NODE__|$NODE|g" deploy/com.palmhome.tvremote.plist > "$PLIST"
launchctl bootout "gui/$(id -u)/com.palmhome.tvremote" 2>/dev/null || true
sleep 1
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "started com.palmhome.tvremote"

echo "== PalmHome (tv.lan)"
if [ -f /opt/homebrew/etc/nginx/servers/tv.conf ]; then
  echo "tv.lan already set up"
else
  curl -fsS -X POST http://127.0.0.1:3000/api/servers -H 'Content-Type: application/json' \
    -d '{"name":"tv","port":8099}'
  echo
fi
