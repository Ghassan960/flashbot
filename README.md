# FlashBot v4: Autopilot + Niche Finder (Railway-ready)

> **Running on Railway?** Follow **RAILWAY.md**. It is a step-by-step guide, about 35 minutes.

Flash loan **arbitrage** and **Aave liquidations** on Arbitrum (Base optional). It runs 24/7 by itself, pays profits out in USDC to an address you choose, refills its own gas, protects itself when things go wrong, and messages you on Telegram.

> **Be realistic.** This bot looks for rare opportunities that professional bots also compete for. Most days may earn little or nothing. Run alert mode first and let the portal's numbers tell you whether trade mode is worth it.

---

## What runs automatically

| Feature | What it does |
|---|---|
| **Arbitrage scanner** | Uniswap V3, Uniswap V2, SushiSwap, Camelot. 2-hop and 3-hop (triangular) routes, checked every block. |
| **Liquidation hunter** | Tracks Aave borrowers and liquidates loans with health factor < 1 using a flash loan, keeping the bonus |
| **Exact profit check** | Simulates every trade on-chain before sending. Unprofitable trades cancel, so you only pay gas. |
| **Auto payout** 💸 | When profit in the contract reaches `minUsd`, the bot converts everything to USDC and sends it to your `PAYOUT_ADDRESS` |
| **Auto gas refill** ⛽ | When the bot wallet's ETH drops below `minEth`, it converts some profit into ETH and refills itself |
| **Circuit breaker** 🛑 | Pauses trading after 3 failures in a row, when failed-trade gas in 24h exceeds your limit, or when the 24h net loss exceeds your limit |
| **Route blacklist** | A route that fails twice is skipped for 2 hours |
| **Telegram alerts** 📱 | Startup, every trade, failures, payouts, gas refills, low gas, circuit breaker, restarts, and a daily summary |
| **Watchdog + auto-restart** 🔄 | If scanning stalls (RPC down or dropped connection), the bot restarts. PM2 also restarts it after a crash or server reboot. |
| **RPC failover** | Put several RPC URLs in `RPC_URL` (comma-separated). If one fails, the next is used. |
| **Auto-add Aave tokens** | Every Aave asset is added to the scan list, so seized collateral can always be sold |
| **Portal** 📊 | Live dashboard: profit, 24h profit, payouts, contract holdings, daily profit chart, health panel, best routes, liquidation watchlist, trade history, log, and **Pause** / **Pay out now** buttons |
| **Multi-chain** | `config.base.json` is included to run a second instance on Base |

---

## Niche finder 🎯 (new in v4)

The niche finder learns **where FlashBot can actually win**. It works in alert mode, so it never risks money.

For every opportunity the bot detects, it records what happened next:

| Outcome | Meaning |
|---|---|
| **ours** | FlashBot took it |
| **taken** | another bot took it (one transaction trading the same pools, or a liquidation by someone else) |
| **moved** | the gap closed through ordinary trading, with no competing bot |
| **unclaimed** | nobody took it before it expired. This is the best signal. |
| **missed** | a liquidation happened that FlashBot never flagged. This exposes blind spots. |

It also counts every competing arbitrage transaction on the watched pools, who sent it, and the priority fee they paid. At startup it replays recent Aave liquidations to size each market and its competitors.

An opportunity counts as **winnable** if FlashBot won it, nobody took it, or it stayed open long enough (`minWindowBlocks`) for FlashBot's transaction to land first. Each niche (token pair + exchanges, triangle loop, or Aave collateral→debt pair) is ranked by **winnable $ per day**. Per-day figures never extrapolate: during the first day they show the total so far.

| Verdict | Rule (configurable in `config.json → niche`) |
|---|---|
| **target** | ≥ $1/day winnable and ≥ 30% of the niche's value winnable |
| **watch** | ≥ $0.20/day winnable |
| **ignore** | crowded or too small |
| **collecting** | fewer than 10 resolved opportunities so far |

**Where to see it:** the *Niche finder* table and the *Top niches over time* chart in the portal. The Telegram daily summary also lists the top 3 niches.

**Focus mode:** set `"niche": { "tradeOnlyTargets": true }`. In trade mode the bot then only trades niches marked **target**; everything else is logged as `not-a-target`.

**Recommended:** run alert mode for 1–2 weeks before trusting the verdicts.

---

## What you need

- A computer or **VPS** that stays on (about $6–12/month, Ubuntu)
- **Node.js 20**
- An **Arbitrum RPC** (Alchemy / Infura / QuickNode): `https://` and `wss://` URLs
- A **new wallet** used only by the bot, with about **$10–20 of ETH on Arbitrum One**
- A **payout address**, e.g. your exchange's **USDC deposit address on Arbitrum One**
- Optional: a **Telegram** account for alerts

You **don't** need any trading capital. The flash loans provide it.

---

## Setup

### 1. Install and test
```
npm install
npm run test-local      # should end with 45 × PASS
```
On a fresh Ubuntu VPS, run `bash setup-vps.sh` instead. It installs Node, installs the bot, runs the test and sets up auto-start.

### 2. Fill in `.env`
```
cp .env.example .env
nano .env
```
- `RPC_URL`, `WS_URL`: from your RPC provider
- `PRIVATE_KEY`: the **bot wallet's** key, never your main wallet
- `PAYOUT_ADDRESS`: where profits go. If it's an exchange deposit address, choose **USDC** on the **Arbitrum One** network in the exchange. The bot pays **native USDC** (not USDC.e).
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`: see below

### 3. Check addresses
Check every address in `config.json` on **arbiscan.io** before trading.

### 4. Deploy your contract
```
npm run deploy
```
Copy the printed `CONTRACT_ADDRESS=` line into `.env`.

### 5. Alert mode first (1–2 weeks)
```
npm run scan
```
Open **http://127.0.0.1:8080**. Watch the *Opportunities* table and its *Net* column. That's what trade mode would have earned.

### 6. Go fully automatic
```
npm run autopilot      # starts 24/7 trade mode under PM2
npm run status         # is it running?
npm run logs           # live log
npm run stop           # stop everything
```

---

## Telegram alerts (5 minutes)
1. In Telegram, message **@BotFather** and send `/newbot`. Copy the **token** into `TELEGRAM_BOT_TOKEN`.
2. Send any message to your new bot.
3. Open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and copy `"chat":{"id": …}` into `TELEGRAM_CHAT_ID`.
4. Restart the bot. You'll receive a 🚀 *Started* message.

The daily summary arrives at `notifications.dailySummaryHour` (default 21:00, in `TZ_NAME` time).

---

## Settings you may want to change (config.json)

| Setting | Default | Meaning |
|---|---|---|
| `autopilot.payout.minUsd` | 50 | Pay out when the contract holds at least this much |
| `autopilot.payout.token` | USDC | What you get paid in |
| `autopilot.gasTopUp.minEth` / `targetEth` | 0.002 / 0.006 | Refill gas below min, up to target |
| `autopilot.maxSlippagePct` | 2 | Max price loss allowed when converting profit |
| `risk.maxConsecutiveFailures` | 3 | Pause after this many failed trades in a row |
| `risk.maxDailyFailedGasUsd` | 5 | Pause if failed trades burn this much gas in 24h |
| `risk.maxDailyLossUsd` | 10 | Pause if the net result over 24h is worse than −$10 |
| `arb.minNetProfitUsd` | 1 | Smallest arbitrage worth sending (after gas) |
| `liquidations.minNetProfitUsd` | 1 | Smallest liquidation worth sending |
| `arb.minPoolLiquidityUsd` | 25000 | Ignore tiny pools (fake gaps) |
| `maxGasPriceGwei` | 1 | Don't trade when gas is unusually expensive |

---

## Running on Base too (optional)
1. `cp .env.example .env.base` and fill it with **Base** RPC URLs. You can reuse the same bot key, but the wallet needs ETH **on Base**.
2. Check the addresses in `config.base.json` on basescan.org.
3. `CONFIG=config.base.json ENV_FILE=.env.base npm run deploy`, then put the contract address in `.env.base`.
4. Uncomment the `flashbot-base` app in `ecosystem.config.js`, then run `npm run autopilot`. The Base portal is at port **8081**.

---

## Viewing the portal on your phone
Set `"dashboard": { "host": "0.0.0.0" }` and a long random `DASHBOARD_TOKEN` in `.env`. Open `http://SERVER-IP:8080/?token=YOUR_TOKEN`. If it's on a VPS, allow port 8080 only from your own IP, or use an SSH tunnel: `ssh -L 8080:127.0.0.1:8080 user@server`.

## Safety
- `.env` holds your bot key. Never share it, upload it or commit it.
- Only the bot wallet can trigger the contract, withdraw from it or pay out of it.
- Keep only gas money in the bot wallet. Profits leave automatically.
- `npm run withdraw` still works manually if you ever want everything sent to the bot wallet instead.

## Known limits
- Uniswap V3 screening uses mid-prices. The on-chain simulation gives the true profit.
- Not supported yet: Camelot stable pairs and V3, Curve, Balancer.
- Liquidations are competitive. Expect to win mostly small ones, or during sharp market drops.
