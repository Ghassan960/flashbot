/*
  FlashBot v4 — arbitrage + Aave liquidations + autopilot + live portal

  node bot.js           ALERT mode (default): finds and prices opportunities, never sends transactions
  node bot.js --trade   TRADE mode: trades, tops up gas and pays out profit automatically
  node bot.js --once    one arbitrage scan + one liquidation check, then exit

  Run 24/7 with auto-restart:  npm run autopilot   (uses PM2, see README)
*/
require('dotenv').config({ path: process.env.ENV_FILE || '.env', quiet: true });
const fs = require('fs');
const { ethers, ABI, lc } = require('./src/util');
const { createStore } = require('./src/store');
const { Markets } = require('./src/markets');
const { Executor } = require('./src/executor');
const { ArbEngine } = require('./src/arb');
const { LiquidationEngine } = require('./src/liquidations');
const { Autopilot } = require('./src/autopilot');
const { Risk } = require('./src/risk');
const { Notifier } = require('./src/notifier');
const { startDashboard } = require('./src/dashboard');
const { NicheTracker } = require('./src/niche');
const { setupMode, resolveContract } = require('./src/setup');

const TRADE = process.argv.includes('--trade') || process.env.MODE === 'trade';
const ONCE = process.argv.includes('--once');
const cfg = JSON.parse(fs.readFileSync(process.env.CONFIG || 'config.json', 'utf8'));
// CONFIG_OVERRIDES: JSON merged over config.json, so settings can be changed from a host's
// variables screen without editing files, e.g. {"niche":{"tradeOnlyTargets":true}}
if (process.env.CONFIG_OVERRIDES) {
  const merge = (a, b) => { for (const [k, v] of Object.entries(b)) { a[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v; } return a; };
  try { merge(cfg, JSON.parse(process.env.CONFIG_OVERRIDES)); } catch (e) { console.error(`CONFIG_OVERRIDES is not valid JSON: ${e.message}`); process.exit(1); }
}
// Where history is saved: DATA_DIR, else a Railway volume, else config.json's dataDir
cfg.dataDir = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || cfg.dataDir || 'data';
if (process.env.TZ_NAME) process.env.TZ = process.env.TZ_NAME;

// CONTRACT_ADDRESS is optional: without it the bot deploys its own contract on first start (src/setup.js).
const missing = [];
if (!process.env.RPC_URL && !process.env.WS_URL) missing.push('RPC_URL (or WS_URL)');
if (!process.env.PRIVATE_KEY) missing.push('PRIVATE_KEY');
else { try { new ethers.Wallet(process.env.PRIVATE_KEY); } catch { missing.push('PRIVATE_KEY (not a valid private key: 0x + 64 hex characters)'); } }
const SETUP = missing.length > 0;
if (SETUP) {
  const notes = [];
  if (process.env.PORT && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR) notes.push('No volume attached yet: add a Volume with mount path /data, so history and the contract address survive restarts.');
  setupMode(missing, notes);
}

function makeProvider(status) {
  if (process.env.WS_URL) {
    status.rpc = 'websocket';
    return new ethers.WebSocketProvider(process.env.WS_URL);
  }
  const urls = process.env.RPC_URL.split(',').map((u) => u.trim()).filter(Boolean);
  const mk = (u) => {
    const p = new ethers.JsonRpcProvider(u, undefined, { staticNetwork: true, batchMaxCount: 1 });
    p.pollingInterval = cfg.pollingMs || 250;
    return p;
  };
  if (urls.length === 1) { status.rpc = 'http'; return mk(urls[0]); }
  // Several RPCs: if one fails or stalls, the next one is used automatically
  status.rpc = `http ×${urls.length} (failover)`;
  const fp = new ethers.FallbackProvider(urls.map((u, i) => ({ provider: mk(u), priority: i + 1, stallTimeout: 1500, weight: 1 })), undefined, { quorum: 1 });
  fp.pollingInterval = cfg.pollingMs || 250;
  return fp;
}

async function main() {
  if (SETUP) return; // setup page is running; wait for variables
  const store = createStore(cfg.dataDir);
  const s = store.state;
  s.status.mode = TRADE ? 'trade' : 'alert';
  s.status.explorer = cfg.explorer || 'https://arbiscan.io';
  s.status.name = cfg.botName || 'FlashBot';
  const notify = new Notifier(`${cfg.botName || 'FlashBot'} (${TRADE ? 'trade' : 'alert'})`, store);
  s.status.telegram = notify.enabled;

  // Portal starts first, so the host's health check passes while the bot loads markets.
  // The parts below fill `ctx` as they come up.
  const ctx = {};
  const server = cfg.dashboard?.enabled && !ONCE ? startDashboard({
    cfg, store,
    onPause: (p) => {
      s.status.paused = p;
      store.log(p ? 'Trading PAUSED from dashboard' : 'Trading RESUMED from dashboard');
      ctx.notify?.send(p ? '⏸ Trading paused from dashboard' : '▶️ Trading resumed from dashboard');
    },
    onSweep: () => (ctx.autopilot ? ctx.autopilot.payout('manual') : { ok: false, error: 'Bot still starting' }),
    extra: () => (ctx.extra ? ctx.extra() : {}),
  }) : null;
  ctx.notify = notify;

  const provider = makeProvider(s.status);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  s.status.wallet = wallet.address;

  // Find or deploy the contract. On failure (no ETH yet, wrong RPC…) keep the portal up and retry,
  // instead of exiting and making the host restart the bot in a loop.
  let contractAddress = null;
  let justDeployed = false;
  for (let attempt = 1; !contractAddress; attempt++) {
    try {
      ({ address: contractAddress, deployed: justDeployed } = await resolveContract({ cfg, provider, wallet, log: store.log,
        ownerOf: (a) => new ethers.Contract(a, ABI.flashBot, provider).owner() }));
      s.status.setupError = null;
    } catch (e) {
      const msg = e.shortMessage || e.message;
      s.status.setupError = msg;
      store.log(`SETUP: ${msg} (retrying in 2 min)`);
      if (attempt === 1) notify.send(`⚙️ Setup needed: ${msg}`);
      if (ONCE) throw e;
      await new Promise((r) => setTimeout(r, 120e3));
    }
  }
  if (justDeployed) notify.send(`📄 FlashBot contract deployed: ${contractAddress}`);

  const signer = new ethers.NonceManager(wallet); // tracks nonces locally so back-to-back transactions never clash
  const bot = new ethers.Contract(contractAddress, ABI.flashBot, signer);
  const mc = new ethers.Contract(cfg.multicall3, ABI.multicall, provider);

  const owner = await bot.owner();
  if (lc(owner) !== lc(wallet.address)) {
    throw new Error(`Wallet ${wallet.address} is not the contract owner (${owner}). Deploy the contract with this wallet.`);
  }
  const net = await provider.getNetwork();
  Object.assign(s.status, { chainId: Number(net.chainId), wallet: wallet.address, contract: contractAddress });
  store.log(`Mode: ${TRADE ? 'TRADE — real transactions!' : 'ALERT only — no transactions'} | chain ${net.chainId} | wallet ${wallet.address}`);

  // payout settings from .env override config
  cfg.autopilot.payout.address = process.env.PAYOUT_ADDRESS || cfg.autopilot.payout.address || '';
  if (cfg.autopilot.payout.address && !ethers.isAddress(cfg.autopilot.payout.address)) throw new Error('PAYOUT_ADDRESS is not a valid address');

  const risk = new Risk(cfg, store, notify);
  const markets = new Markets(cfg, mc, store.log);
  const executor = new Executor({ cfg, bot, provider, store, markets, trade: TRADE, risk, notify });
  const arb = new ArbEngine({ cfg, markets, bot, executor, store, risk });
  const liq = new LiquidationEngine({ cfg, provider, mc, markets, bot, executor, store, risk });
  const autopilot = new Autopilot({ cfg, provider, wallet, bot, mc, markets, store, notify, executor, risk, trade: TRADE });

  await liq.init(); // Aave reserves + USD prices (+ borrowers)
  if (cfg.autoAddAaveTokens) {
    const n = markets.addTokens(liq.reserves.map((r) => ({ symbol: r.symbol, address: r.address, decimals: r.decimals })));
    if (n) store.log(`Added ${n} Aave tokens to the scan list`);
  }
  await markets.discover();
  s.status.tokens = markets.tokens.size;

  // Niche finder: learns which markets FlashBot can actually win
  const niche = new NicheTracker({ cfg, provider, markets, store, notify, wallet: wallet.address, botAddr: contractAddress });
  arb.niche = niche;
  await liq.attachNiche(niche);
  autopilot.niche = niche;

  ctx.autopilot = autopilot;
  ctx.extra = () => ({
    risk: risk.status(),
    autopilot: {
      payoutAddress: cfg.autopilot.payout.address,
      payoutToken: cfg.autopilot.payout.token,
      payoutMinUsd: cfg.autopilot.payout.minUsd,
      payoutEnabled: cfg.autopilot.payout.enabled && !!cfg.autopilot.payout.address,
      gasMinEth: cfg.autopilot.gasTopUp.minEth,
      gasTargetEth: cfg.autopilot.gasTopUp.targetEth,
      gasTopUpEnabled: cfg.autopilot.gasTopUp.enabled,
    },
    niches: niche.summary().slice(0, 50).map(({ daily, ...r }) => r),
    nicheSeries: niche.topSeries(5, 14),
    nicheConfig: { minSamples: niche.c.minSamples, minWindowBlocks: niche.c.minWindowBlocks, tradeOnlyTargets: niche.c.tradeOnlyTargets, open: niche.open.size },
  });

  // ---- arbitrage loop: every new block (fallback timer if blocks are slow) ----
  let busy = false;
  async function arbCycle(blockNumber) {
    if (busy) return;
    busy = true;
    const t0 = Date.now();
    try {
      await markets.refresh();
      s.status.pools = markets.activePools();
      s.status.block = blockNumber || (await provider.getBlockNumber());
      await executor.updateGasPrice();
      if (cfg.arb.enabled) await arb.cycle();
      await niche.onBlock(s.status.block).catch((e) => store.log(`Niche scan error: ${e.shortMessage || e.message}`));
      s.stats.scans++;
      s.status.lastScanMs = Date.now() - t0;
      s.status.lastScanAt = Date.now();
      store.latency(s.status.lastScanMs);
    } catch (e) {
      store.log(`Arb cycle error: ${e.shortMessage || e.message}`);
      notify.send(`❗ Scan error: ${e.shortMessage || e.message}`, { throttleKey: 'scanerr', throttleMs: 30 * 60e3 });
    } finally {
      busy = false;
    }
  }

  await autopilot.refreshHoldings().catch(() => {});
  s.status.ethBalance = ethers.formatEther(await provider.getBalance(wallet.address));
  await arbCycle();
  if (cfg.liquidations.enabled) await liq.cycle();

  if (ONCE) {
    niche._save();
    console.log(JSON.stringify({ stats: s.stats, spreads: s.spreads.slice(0, 5), watchlist: s.watchlist.slice(0, 5), niches: niche.summary().length }, null, 2));
    await provider.destroy?.();
    process.exit(0);
  }

  provider.on('block', (n) => arbCycle(n));
  setInterval(() => { if (Date.now() - (s.status.lastScanAt || 0) > (cfg.fallbackRefreshMs || 2000)) arbCycle(); }, 500);
  if (cfg.liquidations.enabled) setInterval(() => liq.cycle(), cfg.liquidations.checkEveryMs || 3000);
  setInterval(() => liq.refreshPrices().catch((e) => store.log(`Price refresh error: ${e.message}`)), 30000);
  setInterval(() => autopilot.cycle(), cfg.autopilot.checkEveryMs || 60000);
  setTimeout(() => autopilot.cycle(), 3000);

  // ---- watchdog: if scanning stalls (RPC down, socket dropped), exit so PM2 restarts us fresh ----
  const maxStall = (cfg.watchdog?.maxStallSec || 90) * 1000;
  setInterval(() => {
    const age = Date.now() - (s.status.lastScanAt || s.status.startedAt);
    s.status.lastScanAgeSec = Math.round(age / 1000);
    if (age > maxStall) {
      store.log(`WATCHDOG: no successful scan for ${Math.round(age / 1000)}s — restarting`);
      notify.send(`🔄 Watchdog restart: no scan for ${Math.round(age / 1000)}s (RPC problem?)`);
      setTimeout(() => process.exit(1), 2000);
    }
  }, 10000);

  notify.send(`🚀 Started in <b>${TRADE ? 'TRADE' : 'ALERT'}</b> mode\n${markets.activePools()} pools · ${markets.tokens.size} tokens · ${liq.users.size} borrowers\nPayout: ${cfg.autopilot.payout.address ? cfg.autopilot.payout.token + ' → ' + cfg.autopilot.payout.address : 'not set'}`);

  const stop = () => { store.log('Stopping…'); niche._save(); server?.close(); setTimeout(() => process.exit(0), 300); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('unhandledRejection', (e) => store.log(`Unhandled: ${e?.shortMessage || e?.message || e}`));
}

main().catch((e) => { console.error('Fatal:', e.shortMessage || e.message); process.exit(1); });
