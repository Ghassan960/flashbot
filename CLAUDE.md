# FlashBot: context for Claude Code

## What this is
A flash-loan bot on **Arbitrum One**:
- **Arbitrage**: 2-step (same pair, two DEXes) and 3-step (triangular) routes, using Aave flash loans.
- **Aave liquidations**.
- **Autopilot**: auto-payout of profit (converted to USDT or USDC) to `PAYOUT_ADDRESS` once it reaches $50, auto gas refill of the bot wallet, watchdog, RPC failover, auto-added Aave tokens.
- **Risk controls**: circuit breaker (3 failures in a row, $5 of failed gas a day, or a $10 net loss a day), skipping a route for 2h after 2 failures, on-chain no-loss check.
- **Niche finder** (`src/niche.js`): labels each opportunity (FlashBot took it, another bot took it, the price moved back, nobody took it, missed), records competitors and their priority fees, and gives each niche a verdict: target / watch / ignore / collecting. `niche.tradeOnlyTargets` = focus mode.
- **Portal** (`src/dashboard.js`, `public/index.html`): admin login (`DASHBOARD_TOKEN`), read-only investor login (`INVESTOR_TOKEN`), public `/health`.
- Telegram alerts and a daily summary at 21:00 Maldives time.
- Hosted on **Railway**, deployed from this GitHub repo (see `RAILWAY.md`). If required variables are missing, `src/setup.js` serves a setup page instead of exiting, so Railway doesn't restart it in a loop. With no `CONTRACT_ADDRESS`, the bot pre-checks the config addresses and deploys its own contract, saving it to `/data/contract.json`. This needs a volume, and `AUTO_DEPLOY=off` disables it. Data is saved on a volume at `/data`. `MODE=trade` switches on trading. `CONFIG_OVERRIDES` (JSON) is merged over `config.json`.

## Layout
- `contracts/FlashBot.sol`: the contract (flash loan, swaps, liquidation, payout). Only the owner can call it.
- `bot.js`: entry point. `src/`: markets, arb, liquidations, executor, autopilot, risk, niche, store, notifier, dashboard, util.
- `compile.js` uses bundled solc with `evmVersion: 'shanghai'`. This is needed because newer solc defaults to opcodes that ganache can't run. Shanghai also works on Arbitrum.
- `test/local-test.js` + `test/Mocks.sol`: 51 end-to-end checks on ganache. Run with `npm run test-local`. Two checks are timing-flaky, and were before the setup changes: "Niche: rival liquidation classified as taken" and "Hosted: history saved on the volume".
- `config.json` (Arbitrum), `config.base.json` (Base).

## Status
- It has never run on mainnet. **The addresses in `config.json` were written from memory and must be checked on arbiscan.io.** The auto-deploy pre-flight checks only the Aave provider and WETH, not the DEX and token addresses.
- Plan: run alert mode (`npm run scan`, the default) for 2–4 weeks, read the niche finder, then decide.

## Still to build (priority order)
1. **Priority-fee bidding**. Arbitrum now orders transactions by priority fee (Timeboost/PGA-style), so the bot must bid.
2. Running-cost ledger (RPC, Railway, gas) for true net profit.
3. Weekly and monthly profit views in the portal.
4. Optional: Morpho markets, more Base coverage.

## Honest outlook (as told to the user)
Most likely a small loss to a few hundred dollars a month. Professional searchers win most opportunities (a similar open-source liquidation bot won 0 of 539 liquidations on Base in 24h). Treat it as a cheap experiment.

## Money flow
Binance sends ETH on Arbitrum One for gas to the bot wallet. The bot wallet sends transactions to the FlashBot contract, which borrows from Aave, swaps or liquidates, then repays. Profit stays in the contract until it reaches the threshold, then it is swapped to USDT and sent to `PAYOUT_ADDRESS` (the user's Binance USDT deposit address on **Arbitrum One**). To pay out in USDT: `CONFIG_OVERRIDES={"autopilot":{"payout":{"token":"USDT"}}}`.

## Other context
- The user is in the Maldives. Advise a Maldivian lawyer before live trading, because the central bank hasn't approved crypto.
- Investor documents (revised proposal: about $180 a month realistic, staged budget) exist as Claude Docs outside this repo.
- **Never** ask for, accept or commit a private key or seed phrase. `.env` is git-ignored. Secrets go in `.env` locally or in Railway Variables.
