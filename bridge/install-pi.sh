#!/usr/bin/env bash
# Sets up the Couch Remote bridge on a Raspberry Pi (Raspberry Pi OS, Bookworm or newer).
# Safe to run again: it updates the code and leaves your settings and key alone.
#
#   curl -fsSL https://raw.githubusercontent.com/jmsmorris/couch-remote/main/bridge/install-pi.sh | bash

set -euo pipefail

REPO_URL="https://github.com/jmsmorris/couch-remote.git"
APP_DIR="$HOME/couch-remote"
BRIDGE_DIR="$APP_DIR/bridge"
PORT=8787
USER_NAME="$(id -un)"

say() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }

say "1/6  Installing Node.js, adb and git"
sudo apt-get update -qq
sudo apt-get install -y -qq nodejs adb git curl >/dev/null
node -e 'const [maj]=process.versions.node.split(".");if(+maj<18){console.error("Node "+process.version+" is too old (need 18+)");process.exit(1)}'
echo "Node $(node -v), $(adb version | head -1)"

say "2/6  Getting the latest bridge code"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only -q
else
  git clone -q --depth 1 "$REPO_URL" "$APP_DIR"
fi

say "3/6  Finding the Roku TV and Fire TV on your Wi-Fi"
echo "(Make sure the TV is on.)"
(cd "$BRIDGE_DIR" && node bridge.js discover)

say "4/6  Making the bridge start automatically"
sudo tee /etc/systemd/system/couch-remote.service >/dev/null <<EOF
[Unit]
Description=Couch Remote bridge
After=network-online.target
Wants=network-online.target

[Service]
User=$USER_NAME
WorkingDirectory=$BRIDGE_DIR
ExecStart=$(command -v node) $BRIDGE_DIR/bridge.js
Restart=always
RestartSec=3
Environment=HOME=$HOME

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now couch-remote >/dev/null 2>&1
sudo systemctl restart couch-remote
sleep 3
sudo systemctl --no-pager --lines=5 status couch-remote | sed -n '1,3p;/Couch Remote/,$p' || true
echo
echo ">>> Look at the TV now. If the Fire TV asks \"Allow USB debugging?\", tick"
echo ">>> \"Always allow from this computer\" and press OK on the Fire TV remote."
read -r -p "Press Enter when done (or if nothing appeared)... " _ </dev/tty
sudo systemctl restart couch-remote

say "5/6  Giving the bridge a secure https address (Tailscale)"
if ! command -v tailscale >/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if ! tailscale status >/dev/null 2>&1; then
  echo "Open the link below on your phone or computer to sign in to Tailscale:"
  sudo tailscale up
fi
sudo tailscale set --operator="$USER_NAME" >/dev/null 2>&1 || true
echo "If Tailscale prints a link to enable Funnel, open it and approve, then wait here."
sudo tailscale funnel --bg "$PORT"
DNS_NAME="$(tailscale status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')"
PUBLIC_URL="https://$DNS_NAME"
node -e '
  const fs=require("fs"), p=process.argv[1];
  const c=JSON.parse(fs.readFileSync(p,"utf8")); c.publicUrl=process.argv[2];
  fs.writeFileSync(p, JSON.stringify(c,null,2)+"\n");' "$BRIDGE_DIR/config.json" "$PUBLIC_URL"
sudo systemctl restart couch-remote
echo "Bridge address: $PUBLIC_URL"

say "Lights: pairing with Philips Hue and finding Kasa devices"
(cd "$BRIDGE_DIR" && node bridge.js lights </dev/tty) || echo "Lights setup didn't finish; you can run it later with: cd $BRIDGE_DIR && node bridge.js lights"

say "6/6  Checking it works"
sleep 2
if curl -fsS --max-time 20 "$PUBLIC_URL/health" >/dev/null; then
  echo "The bridge is reachable from the internet over https."
else
  echo "Couldn't reach $PUBLIC_URL yet. Funnel can take a minute to start; the pairing link below will still work once it does."
fi
(cd "$BRIDGE_DIR" && node bridge.js pair)
echo "Done. Useful commands:"
echo "  sudo journalctl -u couch-remote -f     watch button presses live"
echo "  sudo systemctl restart couch-remote    restart the bridge"
echo "  nano $BRIDGE_DIR/config.json           change settings (then restart)"
