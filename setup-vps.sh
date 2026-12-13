#!/usr/bin/env bash
# One-time setup on a fresh Ubuntu 22.04/24.04 server (DigitalOcean, Hetzner, AWS…).
# Usage:  bash setup-vps.sh
set -e
echo "==> Installing Node.js 20"
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
echo "==> Installing bot dependencies"
npm install
echo "==> Running the local test"
npm run test-local
echo "==> Making PM2 start the bot automatically after a reboot"
npx pm2 startup systemd -u "$USER" --hp "$HOME" | tail -1 | bash || true
echo
echo "Done. Next steps:"
echo "  1) cp .env.example .env  and fill it in (nano .env)"
echo "  2) npm run deploy        then put CONTRACT_ADDRESS into .env"
echo "  3) npm run scan          (alert mode, check the portal for a few days)"
echo "  4) npm run autopilot     (24/7 trade mode with auto-restart)"
echo "  5) npx pm2 save          (remember it across reboots)"
