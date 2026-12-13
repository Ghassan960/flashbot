# Running FlashBot on Railway (no computer needed)

Railway pulls the bot from your GitHub repo and runs it 24/7. On first start the bot **deploys its own contract** from the bot wallet and saves the address on a Railway volume, so you don't need a Mac for anything. Everything below works from a phone browser.

Expect about **$5–10 a month** on the Hobby plan. The Free plan sleeps when idle, which would make the bot miss opportunities.

- **Code and settings** live in GitHub (`ghassan960/flashbot`).
- **Secrets** (private key, RPC links, passwords) live only in Railway **Variables**.
- **History and the contract address** live on the Railway **volume** at `/data`.

---

## 1. Get what you need (~15 min)

1. **Bot wallet.** In MetaMask, choose *Add account* to make a **new** account used only by the bot. Use *Account details → Show private key* to copy its key. Never share it with anyone, including Claude.
2. **Gas money.** On Binance, withdraw about **$20 of ETH** to that account with network **Arbitrum One**.
3. **RPC links.** At alchemy.com, create an app for **Arbitrum Mainnet**. Copy both URLs: the `https://…` one and the `wss://…` one.
4. **Payout address.** On Binance, go to Wallet → Deposit → **USDT**, choose network **Arbitrum One**, and copy the address. Send a small test amount to it first.
5. **Portal password.** Make up a long password of 12+ characters. Optionally make a second one for an investor.
6. **Telegram (optional).** Create a bot with @BotFather and get your chat ID.

## 2. Connect Railway to GitHub (~5 min)

1. At railway.com, choose the **Hobby** plan and turn on **two-factor sign-in**.
2. **New Project → Deploy from GitHub repo → `ghassan960/flashbot`.**
3. Open the service, go to **Settings → Source**, and set the branch to the one that holds the bot. Currently that's `claude/quirky-albattani-dkeooe`, or `main` once it's merged.

The first start shows the **setup page** ("FlashBot is waiting for setup"). That's expected; the variables come next. It doesn't crash or restart in a loop.

## 3. Add a volume (do this before the variables)

On the project canvas, press **+ / ⌘K → Volume**, attach it to the bot service, and set the mount path to **`/data`**.

The bot refuses to deploy its contract without a volume. Otherwise the contract address would be forgotten on every restart.

## 4. Add the variables

Go to the service, then **Variables → Raw Editor**. Paste this and fill it in:

```
RPC_URL=https://arb-mainnet.g.alchemy.com/v2/YOUR_KEY
WS_URL=wss://arb-mainnet.g.alchemy.com/v2/YOUR_KEY
PRIVATE_KEY=0xYOUR_BOT_WALLET_PRIVATE_KEY
PAYOUT_ADDRESS=0xYOUR_BINANCE_USDT_ADDRESS_ON_ARBITRUM_ONE
CONFIG_OVERRIDES={"autopilot":{"payout":{"token":"USDT"}}}
DASHBOARD_TOKEN=your-long-portal-password
TZ_NAME=Indian/Maldives
```

Optional:
```
INVESTOR_TOKEN=read-only-password-for-investors
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
```

Leave **`CONTRACT_ADDRESS` empty**: the bot deploys the contract itself. Don't add `MODE=trade` yet.

Save. Railway redeploys automatically.

## 5. Finish the settings (service → Settings)

- **Networking → Generate Domain.** This is your portal's web address.
- **Deploy → Healthcheck path:** `/health`
- **Deploy → Restart policy:** `Always`

## 6. First start

Open your domain and sign in with `DASHBOARD_TOKEN`. In the logs (Deployments → View logs) you'll see:

1. `Deploying FlashBot contract from 0x… (est. … ETH)…` This costs a few cents of gas.
2. `FlashBot deployed at 0x…. Saved to the volume.` Optionally copy that address into a `CONTRACT_ADDRESS` variable as a backup.
3. `Mode: ALERT only — no transactions`

Before deploying, the bot checks that the Aave and WETH addresses in `config.json` are real contracts on the network. If they aren't, it stops and tells you why, instead of wasting gas.

The bot now runs in **alert mode**: it finds and measures opportunities but never trades. Leave it for 2–4 weeks and watch the **Niche finder**.

---

## Everyday use

| You want to… | Do this |
|---|---|
| See the portal | Open your Railway domain and sign in |
| See logs | Railway → Deployments → View logs |
| Start real trading | Add variable `MODE=trade`. Railway redeploys automatically. |
| Go back to alert mode | Delete the `MODE` variable |
| Pause trading instantly | **Pause trading** button in the portal |
| Pay out now | **Pay out now** button in the portal |
| Change a setting | Variable `CONFIG_OVERRIDES`, e.g. `{"niche":{"tradeOnlyTargets":true}}` or `{"autopilot":{"payout":{"token":"USDT","minUsd":100}}}` |
| Let an investor watch | Give them the domain and the `INVESTOR_TOKEN` (read-only) |
| Update the bot | Push to the GitHub branch. Railway redeploys by itself. |

---

## Troubleshooting

| What you see | Fix |
|---|---|
| Setup page: "FlashBot is waiting for setup" | It lists which variables are missing. Add them in Variables (step 4). |
| `SETUP: Add a Railway volume at /data…` | Step 3, then redeploy |
| `SETUP: Bot wallet … has 0 ETH; deploying needs about …` | Send ETH on **Arbitrum One** to the wallet shown. The bot retries every 2 minutes. |
| `SETUP: RPC is on chain … but config expects chain 42161` | Your Alchemy app isn't **Arbitrum Mainnet** |
| `SETUP: config.aavePoolAddressesProvider … is not a contract` | An address in `config.json` is wrong. Ask Claude Code to fix it. |
| `… is not the contract owner` | `CONTRACT_ADDRESS` was deployed by a different wallet. Remove the variable to use the auto-deployed one. |
| Portal shows *Portal locked* | Set `DASHBOARD_TOKEN` (12+ characters) |
| Repeated `Arb cycle error` / `rate limit` | Your RPC's free plan is too small. Upgrade it, or add a second RPC: `RPC_URL=https://first…,https://second…` |
| `npm warn config production Use --omit=dev instead` | Harmless. Railway sets an old npm option. |

## Security checklist
- Turn on two-factor sign-in for Railway, GitHub and your email. Anyone who can sign in to your Railway account can read `PRIVATE_KEY`.
- Keep only gas money in the bot wallet. Profits pay out automatically to `PAYOUT_ADDRESS`.
- Never share `DASHBOARD_TOKEN`. Give investors `INVESTOR_TOKEN` instead.
- Never put the private key in GitHub, a chat, or a file in the repo.
