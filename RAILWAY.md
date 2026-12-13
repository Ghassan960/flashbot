# Running FlashBot on Railway

Railway runs the bot 24/7 in the cloud and gives the portal its own web address. You can open it from your phone anywhere. Expect about **$5–10 a month** on the Hobby plan. The Free plan sleeps when idle, which would make the bot miss opportunities.

Setup takes about 35 minutes: Part A on your Mac, then Part B on Railway.

---

## Part A: on your Mac (one time, ~20 min)

You deploy your smart contract from your Mac. Your private key only goes to Railway as an encrypted variable.

1. **Install Node.js 20 or newer** from nodejs.org (the LTS installer).
2. **Unzip** `flashbot-railway.zip`, open **Terminal**, and go into the folder:
   ```
   cd ~/Downloads/flashbot-railway
   npm install
   npm run test-local
   ```
   The test should end with **45 × PASS**.
3. **Create the bot wallet.** In MetaMask, choose *Add account* to make a **new** account used only by the bot. Then use *Account details → Show private key* to copy its key.
4. **Fund it.** Send about **$20 of ETH on the Arbitrum One network** to that account.
5. **Get an RPC.** At alchemy.com, create an app for **Arbitrum Mainnet**. Copy both URLs: the `https://…` one and the `wss://…` one.
6. **Fill in `.env`:**
   ```
   cp .env.example .env
   open -e .env
   ```
   Fill in `RPC_URL`, `WS_URL` and `PRIVATE_KEY`, then save.
7. **Check the addresses** in `config.json` on arbiscan.io. Every exchange, token and Aave address must be right.
8. **Deploy your contract:**
   ```
   npm run deploy
   ```
   Copy the `CONTRACT_ADDRESS=0x…` line it prints. You need it in Part B.

---

## Part B: on Railway (~15 min)

1. **Create an account** at railway.com and choose the **Hobby** plan. Turn on two-factor sign-in in your account settings.
2. **Install the Railway command-line tool (CLI)** on your Mac:
   ```
   brew install railway
   ```
   If you don't have Homebrew, use `npm i -g @railway/cli` instead.
3. **Upload the bot** from the same folder:
   ```
   railway login
   railway init
   railway up
   ```
   Name the project `flashbot` when asked. `.env` is **not** uploaded; `.railwayignore` excludes it. The first start will stop with *"Missing settings"*. That's expected, because the variables come next.
4. **Add the variables.** In the Railway website, open your project, then the service, then **Variables**, then **Raw Editor**. Paste this and fill it in:
   ```
   RPC_URL=https://arb-mainnet.g.alchemy.com/v2/YOUR_KEY
   WS_URL=wss://arb-mainnet.g.alchemy.com/v2/YOUR_KEY
   PRIVATE_KEY=0xYOUR_BOT_WALLET_PRIVATE_KEY
   CONTRACT_ADDRESS=0xFROM_PART_A
   PAYOUT_ADDRESS=0xYOUR_USDC_DEPOSIT_ADDRESS_ON_ARBITRUM
   DASHBOARD_TOKEN=a-long-random-password-at-least-12-characters
   TZ_NAME=Indian/Maldives
   ```
   Optional:
   ```
   INVESTOR_TOKEN=another-password-for-read-only-access
   TELEGRAM_BOT_TOKEN=...
   TELEGRAM_CHAT_ID=...
   ```
   To make a strong token, run `openssl rand -hex 24` in Terminal.
5. **Add a volume.** This keeps the history and niche data when the bot restarts. Press **⌘K** on the project canvas and choose **Volume**. Attach it to the bot service and set the mount path to **`/data`**. The bot finds it automatically.
6. **Settings** (service → Settings):
   - **Networking → Generate Domain.** This is your portal's web address.
   - **Deploy → Healthcheck path:** `/health`
   - **Deploy → Restart policy:** `Always`
7. **Redeploy** (Deployments → ⋯ → Redeploy). Open your domain and sign in with your `DASHBOARD_TOKEN`.

The bot now runs in **alert mode**: it finds and measures opportunities but never trades. Leave it running for 2–4 weeks and watch the **Niche finder**.

---

## Everyday use

| You want to… | Do this |
|---|---|
| See the portal | Open your Railway domain and sign in |
| See logs | Railway → Deployments → View logs, or run `railway logs` |
| Start real trading | Add variable `MODE=trade`. Railway redeploys automatically. |
| Go back to alert mode | Delete the `MODE` variable |
| Pause trading instantly | **Pause trading** button in the portal |
| Change a setting without editing files | Add variable `CONFIG_OVERRIDES`, e.g. `{"niche":{"tradeOnlyTargets":true}}` or `{"autopilot":{"payout":{"minUsd":100}}}` |
| Let an investor watch | Give them the domain and the `INVESTOR_TOKEN`. They see everything but can't pause or pay out. |
| Withdraw manually | On your Mac, with the same `.env`: `npm run withdraw` |
| Update the bot | Replace the files on your Mac, then run `railway up` again |

---

## Troubleshooting

| Message in the logs | Fix |
|---|---|
| `Missing settings: …` | A variable is missing or misspelled (step B4) |
| `… is not the contract owner` | `PRIVATE_KEY` must be the same wallet that ran `npm run deploy` |
| Portal shows *Portal locked* | Set `DASHBOARD_TOKEN` (12+ characters) and redeploy |
| Repeated `Arb cycle error` / `rate limit` | Your RPC's free plan is too small for every-block scanning. Upgrade the plan, or add a second RPC: `RPC_URL=https://first…,https://second…` |
| Niche data resets after a restart | The volume isn't attached at `/data` (step B5) |

## Security checklist
- Turn on two-factor sign-in for Railway and for your email. Anyone who can sign in to your Railway account can read `PRIVATE_KEY`.
- Keep only gas money in the bot wallet. Profits pay out automatically.
- Never share `DASHBOARD_TOKEN`. Give investors `INVESTOR_TOKEN` instead.
- Railway's "config as code" file is being retired, so this guide sets the health check and restart policy in the Railway website instead.
