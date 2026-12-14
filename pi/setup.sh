#!/bin/bash
# One-time setup of the Orange Pi Zero (Armbian Debian) as the TV box.
# Run as root from this folder:  bash setup.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 1; }
cd "$(dirname "$0")"
. /etc/os-release

echo "== hostname: tvbox"
hostnamectl set-hostname tvbox
sed -i 's/^127\.0\.1\.1.*/127.0.1.1\ttvbox/' /etc/hosts
grep -q '^127\.0\.1\.1' /etc/hosts || echo -e '127.0.1.1\ttvbox' >> /etc/hosts

echo "== packages: adb"
apt-get update
apt-get install -y adb curl ca-certificates

echo "== Tailscale"
if ! command -v tailscale >/dev/null; then
  dist=$VERSION_CODENAME
  curl -fsI "https://pkgs.tailscale.com/stable/debian/$dist.noarmor.gpg" >/dev/null || dist=bookworm
  curl -fsSL "https://pkgs.tailscale.com/stable/debian/$dist.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL "https://pkgs.tailscale.com/stable/debian/$dist.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
  apt-get update
  apt-get install -y tailscale
fi
systemctl enable --now tailscaled

echo "== TV tools"
install -m 755 tv /usr/local/bin/tv
install -m 755 wifi-add /usr/local/bin/wifi-add
[ -f /etc/tv.conf ] || install -m 644 tv.conf.example /etc/tv.conf

echo "== hardware watchdog (reboots the Pi if it freezes)"
mkdir -p /etc/systemd/system.conf.d
printf '[Manager]\nRuntimeWatchdogSec=14s\n' > /etc/systemd/system.conf.d/watchdog.conf

echo
echo "Done. Next: tailscale up   (open the link it prints and log in)"
echo "Then: wifi-add   (once for each Wi-Fi network)"
