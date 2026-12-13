// First-run helpers for hosted setups (Railway):
//  - setupMode(): when required variables are missing, serve a page that lists them (instead of
//    exiting, which makes the host restart the bot in a loop).
//  - resolveContract(): find the FlashBot contract (CONTRACT_ADDRESS, or the one saved on the
//    volume), or deploy it from the bot wallet on first start, so no computer is needed.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const VARS = [
  ['RPC_URL', 'Alchemy https:// link for Arbitrum Mainnet', true],
  ['WS_URL', 'Alchemy wss:// link for Arbitrum Mainnet', false],
  ['PRIVATE_KEY', 'Private key of the NEW bot wallet (needs ~$20 of ETH on Arbitrum One)', true],
  ['DASHBOARD_TOKEN', 'Portal password you make up (12+ characters)', true],
  ['PAYOUT_ADDRESS', 'Your Binance USDT deposit address, network Arbitrum One', false],
  ['CONTRACT_ADDRESS', 'Leave empty: the bot deploys its contract on first start', false],
  ['CONFIG_OVERRIDES', 'e.g. {"autopilot":{"payout":{"token":"USDT"}}}', false],
  ['INVESTOR_TOKEN', 'Optional read-only portal password', false],
  ['TELEGRAM_BOT_TOKEN', 'Optional, from @BotFather', false],
  ['TELEGRAM_CHAT_ID', 'Optional', false],
  ['TZ_NAME', 'e.g. Indian/Maldives', false],
];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&lt;', '<': '&gt;', '>': '&gt;', '"': '&quot;' }[c]));

function setupPage(missing, notes) {
  // Shows only WHICH variables are set, never their values.
  const rows = VARS.map(([k, help, req]) => {
    const set = !!process.env[k] || (k === 'RPC_URL' && !!process.env.WS_URL) || (k === 'WS_URL' && !!process.env.RPC_URL);
    const mark = set ? '<span class="ok">✓ set</span>' : req ? '<span class="bad">✗ missing</span>' : '<span class="opt">– not set</span>';
    return `<tr><td><code>${k}</code></td><td>${mark}</td><td>${esc(help)}</td></tr>`;
  }).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FlashBot · setup</title><style>
body{margin:0;background:#0d1117;color:#e6edf3;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px}
main{max-width:760px;margin:auto}h1{font-size:20px}p{color:#8b949e}table{width:100%;border-collapse:collapse;font-size:14px}
td{border-bottom:1px solid #2a313c;padding:8px 6px;vertical-align:top}code{color:#79c0ff}
.ok{color:#3fb950}.bad{color:#f85149;font-weight:600}.opt{color:#8b949e}.box{background:#3a2a12;border:1px solid #6b4b1a;color:#f0c674;padding:10px 12px;border-radius:8px;margin:12px 0}
</style></head><body><main><h1>⚡ FlashBot is waiting for setup</h1>
<p>Missing: <b>${esc(missing.join(', '))}</b>. Add them in Railway → your service → <b>Variables</b>. Railway redeploys automatically when you save.</p>
${notes.map((n) => `<div class="box">${esc(n)}</div>`).join('')}
<table>${rows}</table>
<p>This page never shows the values of your variables.</p></main></body></html>`;
}

// Keeps the process alive and healthy (so the host doesn't restart it in a loop) until variables are added.
function setupMode(missing, notes = []) {
  const msg = `SETUP NEEDED. Missing settings: ${missing.join(', ')}. Add them to .env (on your computer) or to the service's Variables (on Railway).`;
  console.error(msg);
  if (!process.env.PORT) process.exit(1); // on a computer: just stop
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, setup: 'waiting for variables', missing }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(setupPage(missing, notes));
  });
  server.listen(Number(process.env.PORT), '0.0.0.0', () => console.error(`Setup page on port ${process.env.PORT}. Open your Railway web address to see what is missing.`));
  setInterval(() => console.error(msg), 30 * 60e3); // a reminder in the logs every 30 min
  return server;
}

const ERC20 = ['function symbol() view returns (string)'];
const PROVIDER = ['function getPool() view returns (address)'];

// Returns { address, deployed } for the FlashBot contract to use. Order:
//  1. CONTRACT_ADDRESS variable
//  2. contract.json saved on the data volume by an earlier auto-deploy
//  3. deploy a new one from the bot wallet (unless AUTO_DEPLOY=off)
async function resolveContract({ cfg, provider, wallet, log, ownerOf }) {
  if (process.env.CONTRACT_ADDRESS) {
    if (!ethers.isAddress(process.env.CONTRACT_ADDRESS)) throw new Error('CONTRACT_ADDRESS is not a valid address');
    return { address: process.env.CONTRACT_ADDRESS, deployed: false };
  }
  const net = await provider.getNetwork();
  const chainId = Number(net.chainId);
  const file = path.join(cfg.dataDir, 'contract.json');
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  if (saved && saved.chainId === chainId && saved.owner?.toLowerCase() === wallet.address.toLowerCase()) {
    const code = await provider.getCode(saved.address);
    if (code && code !== '0x') {
      log(`Using FlashBot contract ${saved.address} (deployed ${saved.deployedAt}, saved on the volume)`);
      return { address: saved.address, deployed: false };
    }
    log(`Saved contract ${saved.address} has no code on chain ${chainId}; deploying a new one`);
  } else if (saved) {
    log(`Saved contract ${saved.address} belongs to another wallet or network; ignoring it`);
  }

  if (process.env.AUTO_DEPLOY === 'off') throw new Error('No CONTRACT_ADDRESS set and AUTO_DEPLOY=off. Run npm run deploy and set CONTRACT_ADDRESS.');
  const onHost = !!process.env.PORT;
  if (onHost && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR) {
    throw new Error('Add a Railway volume at /data before the first start. Without it the deployed contract address would be forgotten on every restart.');
  }
  if (cfg.chainId && Number(cfg.chainId) !== chainId) {
    throw new Error(`RPC is on chain ${chainId} but config expects chain ${cfg.chainId}. Check that RPC_URL is for Arbitrum Mainnet.`);
  }

  // Pre-flight: the constructor reads these. Wrong addresses would waste gas on a useless contract.
  const weth = (cfg.baseTokens || []).find((t) => t.symbol === 'WETH');
  if (!weth) throw new Error('config.baseTokens must include WETH');
  const hasCode = async (a) => { const c = await provider.getCode(a); return c && c !== '0x'; };
  if (!(await hasCode(cfg.aavePoolAddressesProvider))) throw new Error(`config.aavePoolAddressesProvider ${cfg.aavePoolAddressesProvider} is not a contract on chain ${chainId}`);
  const pool = await new ethers.Contract(cfg.aavePoolAddressesProvider, PROVIDER, provider).getPool().catch(() => null);
  if (!pool || !(await hasCode(pool))) throw new Error('config.aavePoolAddressesProvider did not return a valid Aave pool (getPool)');
  const wsym = await new ethers.Contract(weth.address, ERC20, provider).symbol().catch(() => null);
  if (wsym !== 'WETH') throw new Error(`config WETH address ${weth.address} is not WETH (symbol: ${wsym})`);

  const { compile } = require('../compile');
  const { FlashBot } = compile([path.join(__dirname, '..', 'contracts', 'FlashBot.sol')]);
  const factory = new ethers.ContractFactory(FlashBot.abi, FlashBot.bytecode, wallet);
  const txReq = await factory.getDeployTransaction(cfg.aavePoolAddressesProvider, weth.address);
  const gas = await provider.estimateGas({ ...txReq, from: wallet.address });
  const fee = await provider.getFeeData();
  const cost = gas * (fee.maxFeePerGas || fee.gasPrice || 0n);
  const bal = await provider.getBalance(wallet.address);
  if (bal < cost) {
    throw new Error(`Bot wallet ${wallet.address} has ${ethers.formatEther(bal)} ETH; deploying needs about ${ethers.formatEther(cost)} ETH. Send ETH on Arbitrum One to it.`);
  }

  log(`Deploying FlashBot contract from ${wallet.address} (est. ${ethers.formatEther(cost)} ETH)…`);
  const c = await factory.deploy(cfg.aavePoolAddressesProvider, weth.address);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const owner = ownerOf ? await ownerOf(address) : wallet.address;
  if (owner.toLowerCase() !== wallet.address.toLowerCase()) throw new Error(`Deployed contract ${address} has unexpected owner ${owner}`);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ address, chainId, owner: wallet.address, deployTx: c.deploymentTransaction()?.hash, deployedAt: new Date().toISOString() }, null, 2));
  log(`FlashBot deployed at ${address}. Saved to the volume. (Optional: add CONTRACT_ADDRESS=${address} to Variables as a backup.)`);
  return { address, deployed: true };
}

module.exports = { setupMode, resolveContract };
