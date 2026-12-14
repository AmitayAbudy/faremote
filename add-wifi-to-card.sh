#!/bin/bash
# Put a Wi-Fi network on the Armbian SD card before its first boot.
#   bash add-wifi-to-card.sh [disk]      (default disk4)
# Asks for the network name and password; the password is not shown or kept on the Mac.
# The Pi will still prefer Ethernet when a cable is plugged in.
set -euo pipefail
DEBUGFS=/opt/homebrew/opt/e2fsprogs/sbin/debugfs
DISK=${1:-disk4}

if [ -n "${TEST_TARGET:-}" ]; then          # testing: write into an ext4 image file instead
  PART=$TEST_TARGET; SUDO=
else
  info=$(diskutil info "$DISK")
  echo "$info" | grep -q "Protocol: *Secure Digital" || { echo "$DISK is not an SD card - stopping"; exit 1; }
  echo "$info" | grep -q "Removable Media: *Removable" || { echo "$DISK is not removable - stopping"; exit 1; }
  PART=/dev/${DISK}s1; SUDO=sudo
fi
$SUDO "$DEBUGFS" -R "stat /etc/netplan/10-dhcp-all-interfaces.yaml" "$PART" 2>/dev/null | grep -q "Type: regular" \
  || { echo "$PART doesn't look like the Armbian card - stopping"; exit 1; }

read -r -p "Wi-Fi name (SSID): " ssid
[ -n "$ssid" ] || { echo "empty name"; exit 1; }
read -r -s -p "Wi-Fi password: " psk; echo
[ ${#psk} -ge 8 ] || { echo "WPA passwords are at least 8 characters"; exit 1; }

tmp=$(mktemp); trap 'rm -f "$tmp" "$tmp.old"' EXIT
# Keep networks already on the card, so this can be run once per network.
$SUDO "$DEBUGFS" -R "dump /etc/netplan/60-wifi.yaml $tmp.old" "$PART" >/dev/null 2>&1 || true
[ -f "$tmp.old" ] || : > "$tmp.old"
python3 - "$tmp.old" "$tmp" wlan0 "$ssid" "$psk" <<'PY'
import sys, json
old, new, dev, ssid, psk = sys.argv[1:]
nets = {}
for line in open(old):
    if line.startswith("#NETS "):
        nets = json.loads(line[6:])
nets[ssid] = psk
q = json.dumps
out = ["#NETS " + json.dumps(nets), "network:", "  version: 2", "  wifis:",
       f"    {dev}:", "      dhcp4: true", "      dhcp4-overrides:", "        route-metric: 2000",
       "      optional: true", "      regulatory-domain: IL", "      access-points:"]
for s, p in nets.items():
    out += [f"        {q(s)}:", f"          password: {q(p)}"]
open(new, "w").write("\n".join(out) + "\n")
PY

$SUDO "$DEBUGFS" -w -f - "$PART" >/dev/null 2>&1 <<EOF
rm /etc/netplan/60-wifi.yaml
write $tmp /etc/netplan/60-wifi.yaml
sif /etc/netplan/60-wifi.yaml mode 0100600
sif /etc/netplan/60-wifi.yaml uid 0
sif /etc/netplan/60-wifi.yaml gid 0
EOF

# Read it back to confirm.
$SUDO "$DEBUGFS" -R "dump /etc/netplan/60-wifi.yaml $tmp.old" "$PART" >/dev/null 2>&1
cmp -s "$tmp" "$tmp.old" || { echo "write failed - card not changed correctly"; exit 1; }
echo "Saved \"$ssid\". Networks on the card: $(python3 -c 'import sys,json;print(", ".join(json.loads(open(sys.argv[1]).readline()[6:])))' "$tmp.old")"
[ -n "${TEST_TARGET:-}" ] || { sync; diskutil eject "/dev/$DISK" >/dev/null && echo "Card ejected - put it in the Pi."; }
