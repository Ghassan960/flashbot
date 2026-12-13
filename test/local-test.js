/*
  End-to-end test on a private local blockchain with fake tokens, 3 exchange types and a fake Aave.
  Checks: pool discovery, 2-hop + triangular arbitrage, liquidation, trade execution, dashboard.
  Run: npm run test-local
*/
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const ganache = require('ganache');
const { ethers } = require('ethers');
const { compile } = require('../compile');

const execFileP = promisify(execFile);
const ROOT = path.join(__dirname, '..');
const PORT = 8548;
const DASH = 8091;
const U = (n, d) => ethers.parseUnits(String(n), d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = ganache.server({ wallet: { deterministic: true }, logging: { quiet: true }, chain: { chainId: 1337 } });
  await server.listen(PORT);
  const accts = server.provider.getInitialAccounts();
  const pk = accts[Object.keys(accts)[0]].secretKey;
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`);
  const wallet = new ethers.NonceManager(new ethers.Wallet(pk, provider));
  const me = await wallet.getAddress();

  const C = compile([path.join(ROOT, 'contracts/FlashBot.sol'), path.join(ROOT, 'test/Mocks.sol')]);
  const deploy = async (name, ...args) => {
    const c = await new ethers.ContractFactory(C[name].abi, C[name].bytecode, wallet).deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const addr = (c) => c.getAddress();
  const tx = async (p) => (await p).wait();

  // ---- tokens ----
  const usdc = await deploy('MockERC20', 'USDC', 6);
  const weth = await deploy('MockWETH');
  await tx(weth.deposit({ value: U(100, 18) })); // real ETH backing so unwrapping works
  const arbT = await deploy('MockERC20', 'ARB', 18);
  const link = await deploy('MockERC20', 'LINK', 18);
  for (const [t, d] of [[usdc, 6], [weth, 18], [arbT, 18], [link, 18]]) await tx(t.mint(me, U(1e12, d)));

  // ---- exchanges ----
  const v2f = await deploy('MockV2Factory');
  const camf = await deploy('MockV2Factory');
  const v3f = await deploy('MockV3Factory');
  const sushiRouter = await deploy('MockV2Router', await addr(v2f));
  const camRouter = await deploy('MockCamelotRouter', await addr(camf));
  const v3Router = await deploy('MockV3Router', await addr(v3f));

  async function seed(pool, tA, amtA, amtB) {
    for (const t of [usdc, weth, arbT, link]) await tx(t.approve(await addr(pool), ethers.MaxUint256));
    await tx(pool.addLiquidity(await addr(tA), amtA, amtB));
  }
  async function v2(a, b, amtA, amtB) {
    const p = await deploy('MockV2Pair', await addr(a), await addr(b));
    await tx(v2f.setPair(await addr(a), await addr(b), await addr(p)));
    await seed(p, a, amtA, amtB);
  }
  async function cam(a, b, amtA, amtB) {
    const p = await deploy('MockCamelotPair', await addr(a), await addr(b), 300, 300);
    await tx(camf.setPair(await addr(a), await addr(b), await addr(p)));
    await seed(p, a, amtA, amtB);
  }
  async function v3(a, b, fee, amtA, amtB) {
    const p = await deploy('MockV3Pool', await addr(a), await addr(b), fee);
    await tx(v3f.setPool(await addr(a), await addr(b), fee, await addr(p)));
    await seed(p, a, amtA, amtB);
  }

  // Fair prices: WETH $3000, ARB $0.50, LINK $15
  await v3(usdc, weth, 500, U(3_000_000, 6), U(1000, 18));
  await v2(usdc, weth, U(1_500_000, 6), U(500, 18));
  await v3(arbT, usdc, 3000, U(1_000_000, 18), U(500_000, 6));
  await v2(arbT, usdc, U(1_000_000, 18), U(530_000, 6)); // ARB 6% dearer on Sushi -> 2-hop gap
  await cam(weth, link, U(200, 18), U(40_000, 18)); // LINK = $15 on Camelot
  await v2(link, usdc, U(30_000, 18), U(480_000, 6)); // LINK = $16 on Sushi -> triangular gap

  // ---- Aave ----
  const aave = await deploy('MockAave');
  for (const [t, px, d] of [[usdc, 1e8, 6], [weth, 3000e8, 18], [arbT, 0.5e8, 18], [link, 15e8, 18]]) {
    await tx(aave.addReserve(await addr(t), BigInt(px), d));
  }
  await tx(usdc.mint(await addr(aave), U(50_000_000, 6)));
  await tx(weth.mint(await addr(aave), U(20_000, 18)));
  const risky = ethers.Wallet.createRandom().address;
  const almost = ethers.Wallet.createRandom().address;
  const safe = ethers.Wallet.createRandom().address;
  await tx(aave.setPosition(risky, await addr(weth), await addr(usdc), U(10, 18), U(26_000, 6), U(0.97, 18)));
  await tx(aave.setPosition(almost, await addr(weth), await addr(usdc), U(5, 18), U(11_000, 6), U(1.02, 18)));
  await tx(aave.setPosition(safe, await addr(weth), await addr(usdc), U(20, 18), U(20_000, 6), U(2.4, 18)));

  const mc = await deploy('Multicall3');
  // Bot uses its own wallet with only a little ETH, so the gas top-up has to kick in
  const botWallet = ethers.Wallet.createRandom().connect(provider);
  await tx(wallet.sendTransaction({ to: botWallet.address, value: U(0.045, 18) }));
  const C2 = C.FlashBot;
  const bot = await new ethers.ContractFactory(C2.abi, C2.bytecode, botWallet).deploy(await addr(aave), await addr(weth));
  await bot.waitForDeployment();
  const botAddr = await addr(bot);
  const payoutAddr = ethers.Wallet.createRandom().address;

  // Fake Telegram server to capture alerts
  const tgMessages = [];
  const tg = require('http').createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => { try { tgMessages.push(JSON.parse(body).text); } catch {} res.end('{"ok":true}'); });
  });
  await new Promise((r) => tg.listen(8099, r));

  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  Object.assign(cfg, {
    chainId: 1337,
    aavePoolAddressesProvider: await addr(aave),
    multicall3: await addr(mc),
    dexes: [
      { name: 'UniswapV3', kind: 'v3', factory: await addr(v3f), router: await addr(v3Router), feeTiers: [500, 3000] },
      { name: 'SushiSwapV2', kind: 'v2', factory: await addr(v2f), router: await addr(sushiRouter), feeBps: 30 },
      { name: 'CamelotV2', kind: 'camelot', factory: await addr(camf), router: await addr(camRouter) },
    ],
    baseTokens: [
      { symbol: 'USDC', address: await addr(usdc), decimals: 6, loanSizes: [1000, 5000, 20000] },
      { symbol: 'WETH', address: await addr(weth), decimals: 18, loanSizes: [1, 5] },
    ],
    tradeTokens: [
      { symbol: 'ARB', address: await addr(arbT), decimals: 18 },
      { symbol: 'LINK', address: await addr(link), decimals: 18 },
    ],
    maxGasPriceGwei: 1000,
    fallbackRefreshMs: 1000,
    cooldownMs: 0,
    dashboard: { enabled: true, host: '127.0.0.1', port: DASH },
    dataDir: path.join(__dirname, 'tmp-data'),
    autoAddAaveTokens: true,
  });
  cfg.autopilot = {
    checkEveryMs: 2000, maxSlippagePct: 3,
    payout: { enabled: true, address: '', token: 'USDC', minUsd: 50, dustUsd: 1 },
    gasTopUp: { enabled: true, minEth: 0.05, targetEth: 0.2 },
  };
  cfg.notifications = { dailySummaryHour: new Date().getHours() };
  cfg.watchdog = { maxStallSec: 120 };
  cfg.arb.minPoolLiquidityUsd = 1000;
  cfg.liquidations.lookbackBlocks = 100000;
  cfg.liquidations.logChunkBlocks = 1000;
  cfg.liquidations.checkEveryMs = 1000;
  cfg.niche = { expireBlocks: 10, minWindowBlocks: 2, scanEveryBlocks: 2, maxTxLookups: 40, minSamples: 1, targetUsdPerDay: 0.01, watchUsdPerDay: 0.001, minWinnableShare: 0.3, tradeOnlyTargets: false };
  cfg.network = 'Testnet';
  fs.rmSync(cfg.dataDir, { recursive: true, force: true });
  const cfgPath = path.join(__dirname, 'tmp-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const env = {
    ...process.env, CONFIG: cfgPath, ENV_FILE: '/dev/null', RPC_URL: `http://127.0.0.1:${PORT}`, PRIVATE_KEY: botWallet.privateKey,
    CONTRACT_ADDRESS: botAddr, WS_URL: '', PAYOUT_ADDRESS: payoutAddr,
    TELEGRAM_BOT_TOKEN: 'TEST', TELEGRAM_CHAT_ID: '1', TELEGRAM_API: 'http://127.0.0.1:8099',
  };
  const results = [];
  const check = (name, ok, extra = '') => results.push([name, !!ok, extra]);

  // ---------- 1) ALERT mode, single pass ----------
  console.log('\n===== 1) ALERT mode (--once) =====');
  const { stdout } = await execFileP('node', [path.join(ROOT, 'bot.js'), '--once'], { env, cwd: ROOT });
  console.log(stdout);
  check('Discovered all 6 pools', /Discovered 6 pools/.test(stdout));
  check('Found 3 Aave borrowers', /3 borrowers/.test(stdout));
  check('Alert: 2-hop ARB opportunity', /OPPORTUNITY \[arb\] USDC →\[UniswapV3 0.3%\] ARB →\[SushiSwapV2 0.3%\] USDC/.test(stdout));
  check('Alert: triangular LINK opportunity', /OPPORTUNITY \[arb\] USDC .*LINK .*USDC/.test(stdout) && /CamelotV2/.test(stdout));
  check('Alert: liquidation opportunity', /OPPORTUNITY \[liq\]/.test(stdout));
  check('Alert mode sent no transactions', (await usdc.balanceOf(botAddr)) === 0n);

  // ---------- 2) TRADE mode, running with dashboard ----------
  console.log('===== 2) TRADE mode (live, with dashboard) =====');
  const child = spawn('node', [path.join(ROOT, 'bot.js'), '--trade'], { env, cwd: ROOT });
  let out = '';
  child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
  child.stderr.on('data', (d) => { out += d; process.stdout.write(d); });

  let st = null;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      st = await (await fetch(`http://127.0.0.1:${DASH}/api/state`)).json();
      const types = new Set(st.trades.filter((t) => t.action === 'traded').map((t) => t.type));
      if (types.has('arb') && types.has('liq') && st.trades.filter((t) => t.type === 'arb' && t.action === 'traded').length >= 2
        && st.payouts.length >= 1 && st.gasTopups.length >= 1 && st.holdings.length === 0) break;
    } catch { /* dashboard not up yet */ }
  }
  // Telegram messages are sent one per ~1 s; give the queue time to drain
  for (let i = 0; i < 40 && !['Payout sent', 'Gas topped up', 'Daily summary'].every((k) => tgMessages.some((m) => m.includes(k))); i++) await sleep(1000);
  const page = await fetch(`http://127.0.0.1:${DASH}/`);
  const html = await page.text();
  const sse = await new Promise((resolve) => {
    const req = require('http').get(`http://127.0.0.1:${DASH}/api/events`, (res) => {
      res.once('data', (d) => { resolve(String(d)); req.destroy(); });
    });
    req.on('error', () => resolve(''));
  });
  const manual = await (await fetch(`http://127.0.0.1:${DASH}/api/sweep`, { method: 'POST' })).json();
  const paused = await (await fetch(`http://127.0.0.1:${DASH}/api/pause`, { method: 'POST' })).json();
  child.kill('SIGTERM');
  await sleep(500);

  const traded = (st?.trades || []).filter((t) => t.action === 'traded');
  const pos = await aave.pos(risky);
  const paidUsdc = await usdc.balanceOf(payoutAddr);
  const leftUsdc = await usdc.balanceOf(botAddr);
  const leftWeth = await weth.balanceOf(botAddr);
  const botEth = Number(ethers.formatEther(await provider.getBalance(botWallet.address)));
  check('Dashboard page served', page.status === 200 && html.includes('FlashBot Portal'));
  check('Dashboard live stream works', sse.startsWith('data: {'));
  check('Dashboard pause button works', paused.paused === true);
  check('Executed 2-hop arbitrage', traded.some((t) => t.type === 'arb' && t.route.includes('ARB')));
  check('Executed triangular arbitrage', traded.some((t) => t.type === 'arb' && t.route.includes('LINK')));
  check('Executed liquidation', traded.some((t) => t.type === 'liq'), traded.find((t) => t.type === 'liq')?.route);
  check('Risky Aave loan was reduced', pos.debtAmt < U(26_000, 6), `debt now ${ethers.formatUnits(pos.debtAmt, 6)} USDC`);
  check('Auto payout: USDC sent to payout address', paidUsdc > 0n, `${ethers.formatUnits(paidUsdc, 6)} USDC`);
  check('Auto payout converted WETH profit too', (st?.payouts || []).some((p) => /WETH/.test(p.from)) || leftWeth === 0n, (st?.payouts || []).map((p) => p.from).join(' | '));
  check('Contract emptied after payout', leftUsdc === 0n && leftWeth === 0n);
  check('Gas top-up converted profit to ETH', (st?.gasTopups || []).length >= 1 && botEth > 0.05, `bot wallet ${botEth.toFixed(4)} ETH`);
  check('Pay-out-now button works', manual.ok === true);
  check('Telegram: start alert', tgMessages.some((m) => m.includes('Started')));
  check('Telegram: trade alert', tgMessages.some((m) => m.includes('profit')));
  check('Telegram: payout alert', tgMessages.some((m) => m.includes('Payout sent')));
  check('Telegram: gas top-up alert', tgMessages.some((m) => m.includes('Gas topped up')));
  check('Telegram: daily summary', tgMessages.some((m) => m.includes('Daily summary')));
  check('Dashboard shows health + daily data', !!st?.risk && (st?.daily || []).length === 14);
  check('Watchlist shows borrowers', (st?.watchlist || []).length >= 2);
  check('Profit chart has data', (st?.profitSeries || []).length >= 2);
  check('No failed trades', !(st?.trades || []).some((t) => t.action === 'failed'));


  // ---------- 3) NICHE FINDER: alert mode with a rival bot ----------
  console.log('===== 3) NICHE FINDER (alert mode, rival bot active) =====');
  wallet.reset();
  const rival = new ethers.NonceManager(new ethers.Wallet(accts[Object.keys(accts)[1]].secretKey, provider));
  const rivalAddr = (await rival.getAddress()).toLowerCase();
  const competitor = await deploy('MockCompetitor');
  const compAddr = (await addr(competitor)).toLowerCase();
  // Re-open the ARB gap and the LINK loop, and create a new risky Aave loan
  await tx(usdc.approve(await addr(sushiRouter), ethers.MaxUint256));
  await tx(sushiRouter.swapExactTokensForTokens(U(16_000, 6), 0, [await addr(usdc), await addr(arbT)], me, 9e9));
  await tx(sushiRouter.swapExactTokensForTokens(U(25_000, 6), 0, [await addr(usdc), await addr(link)], me, 9e9));
  const risky2 = ethers.Wallet.createRandom().address;
  await tx(aave.setPosition(risky2, await addr(weth), await addr(usdc), U(10, 18), U(26_000, 6), U(0.97, 18)));
  await tx(usdc.mint(compAddr, U(200_000, 6)));
  await tx(usdc.mint(rivalAddr, U(100_000, 6)));

  const alertBot = spawn('node', [path.join(ROOT, 'bot.js')], { env, cwd: ROOT });
  let out3 = '';
  alertBot.stdout.on('data', (d) => { out3 += d; process.stdout.write(d); });
  alertBot.stderr.on('data', (d) => { out3 += d; process.stdout.write(d); });
  const getState = async () => { try { return await (await fetch(`http://127.0.0.1:${DASH}/api/state`)).json(); } catch { return null; } };
  let s3 = null;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    s3 = await getState();
    if (s3 && (s3.nicheConfig?.open || 0) >= 2 && /Liquidatable|OPPORTUNITY \[liq\]/.test(out3)) break;
  }
  await sleep(2500); // let the loan watcher record the risky loan
  // The rival bot strikes: takes the ARB arbitrage and liquidates the risky loan
  const rUsdc = usdc.connect(rival);
  await tx(competitor.connect(rival).arb(await addr(usdc), U(15_000, 6), await addr(v3Router), 3000, await addr(arbT), await addr(sushiRouter)));
  await tx(rUsdc.approve(await addr(aave), ethers.MaxUint256));
  await tx(aave.connect(rival).liquidationCall(await addr(weth), await addr(usdc), risky2, U(13_000, 6), false));
  // Time passes: blocks keep coming, nobody takes the LINK loop
  for (let i = 0; i < 16; i++) { await provider.send('evm_mine', []); await sleep(350); }
  const findN = (st, f) => (st?.niches || []).find(f);
  for (let i = 0; i < 40; i++) {
    s3 = await getState();
    const a = findN(s3, (n) => n.label.includes('ARB/USDC') && n.outcomes.taken > 0);
    const l = findN(s3, (n) => n.label.includes('LINK') && n.outcomes.unclaimed > 0);
    const q = findN(s3, (n) => n.strategy === 'liquidation' && n.outcomes.taken > 0);
    if (a && l && q) break;
    await provider.send('evm_mine', []);
    await sleep(700);
  }
  if (process.env.SCREENSHOT) await execFileP('python3', [process.env.SCREENSHOT, `http://127.0.0.1:${DASH}/`]).catch((e) => console.log(e.message));
  alertBot.kill('SIGTERM');
  await sleep(500);

  const arbN = findN(s3, (n) => n.label.includes('ARB/USDC') && n.outcomes.taken > 0);
  const loopN = findN(s3, (n) => n.label.includes('LINK') && n.outcomes.unclaimed > 0);
  const liqN = findN(s3, (n) => n.strategy === 'liquidation' && n.outcomes.taken > 0);
  check('Niche: own wins recorded from trade mode', (s3?.niches || []).some((n) => n.outcomes.ours > 0), (s3?.niches || []).filter((n) => n.outcomes.ours).map((n) => n.label).join(' | '));
  check('Niche: rival arbitrage classified as taken', !!arbN && arbN.topWinner === compAddr, arbN && `${arbN.label}, winner ${arbN.topWinner}`);
  check('Niche: untouched loop classified as unclaimed', !!loopN, loopN?.label);
  check('Niche: unclaimed loop marked as target', loopN?.verdict === 'target', loopN && `${loopN.verdict}, $${loopN.winnablePerDay.toFixed(2)}/day winnable`);
  check('Niche: rival liquidation classified as taken', !!liqN && liqN.topWinner === rivalAddr, liqN && `${liqN.label}, winner ${liqN.topWinner}`);
  check('Niche: past liquidations counted from look-back', (s3?.niches || []).some((n) => n.history?.count > 0));
  check('Niche: competing bot transactions counted', (arbN?.botTxsPerDay || 0) > 0);
  check('Niche: chart series available', (s3?.nicheSeries?.series || []).length >= 1);
  check('Niche: alert mode sent no transactions', (s3?.trades || []).filter((t) => t.action === 'traded').length === traded.length);
  console.log('\n===== NICHES =====');
  for (const n of s3?.niches || []) console.log(`${n.verdict.padEnd(10)} ${n.label.padEnd(44)} samples ${n.samples} ours ${n.outcomes.ours} taken ${n.outcomes.taken} moved ${n.outcomes.moved} unclaimed ${n.outcomes.unclaimed} missed ${n.outcomes.missed} | winnable $${n.winnablePerDay.toFixed(2)}/day | competitors ${n.competitors}`);


  // ---------- 4) HOSTED MODE (Railway-style): PORT, login, read-only investor access, volume ----------
  console.log('===== 4) HOSTED MODE (Railway-style) =====');
  const HPORT = 8096;
  const volume = path.join(__dirname, 'tmp-volume');
  fs.rmSync(volume, { recursive: true, force: true });
  const henv = { ...env, PORT: String(HPORT), DASHBOARD_TOKEN: 'admin-token-123456', INVESTOR_TOKEN: 'investor-token-123', RAILWAY_VOLUME_MOUNT_PATH: volume,
    CONFIG_OVERRIDES: JSON.stringify({ botName: 'FlashBot Hosted' }) };
  const hosted = spawn('node', [path.join(ROOT, 'bot.js')], { env: henv, cwd: ROOT });
  let hout = '';
  hosted.stdout.on('data', (d) => { hout += d; });
  hosted.stderr.on('data', (d) => { hout += d; });
  const H = `http://127.0.0.1:${HPORT}`;
  let health = null;
  for (let i = 0; i < 30 && !health; i++) { await sleep(500); try { health = await (await fetch(`${H}/health`)).json(); } catch {} }
  const noAuthPage = await (await fetch(`${H}/`)).text();
  const noAuthApi = (await fetch(`${H}/api/state`)).status;
  const wrong = (await fetch(`${H}/login`, { method: 'POST', body: 'token=nope', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' })).status;
  const login = async (t) => (await fetch(`${H}/login`, { method: 'POST', body: `token=${t}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' })).headers.get('set-cookie')?.split(';')[0];
  const adminCookie = await login('admin-token-123456');
  const viewCookie = await login('investor-token-123');
  let adminState = null;
  for (let i = 0; i < 40; i++) { adminState = await (await fetch(`${H}/api/state`, { headers: { cookie: adminCookie } })).json(); if (adminState.niches) break; await sleep(1000); }
  const viewState = await (await fetch(`${H}/api/state`, { headers: { cookie: viewCookie } })).json();
  const viewPause = (await fetch(`${H}/api/pause`, { method: 'POST', headers: { cookie: viewCookie } })).status;
  const adminPause = await (await fetch(`${H}/api/pause`, { method: 'POST', headers: { cookie: adminCookie } })).json();
  await sleep(1500);
  hosted.kill('SIGTERM');
  await sleep(800);
  check('Hosted: /health is public', health?.ok === true);
  check('Hosted: portal asks to sign in', noAuthPage.includes('access token') && noAuthApi === 401);
  check('Hosted: wrong token refused', wrong === 401);
  check('Hosted: admin sign-in works', adminState?.viewer?.role === 'admin' && !!adminCookie);
  check('Hosted: investor gets read-only view', viewState?.viewer?.role === 'viewer' && viewPause === 403);
  check('Hosted: admin can pause', adminPause.paused === true);
  check('Hosted: CONFIG_OVERRIDES applied', adminState?.status?.name === 'FlashBot Hosted');
  check('Hosted: history saved on the volume', fs.existsSync(path.join(volume, 'opportunities.csv')) && fs.existsSync(path.join(volume, 'niches.json')));
  // Locked when public without a token
  const locked = spawn('node', [path.join(ROOT, 'bot.js')], { env: { ...henv, PORT: String(HPORT + 1), DASHBOARD_TOKEN: '' }, cwd: ROOT });
  let lockedStatus = null;
  for (let i = 0; i < 30 && !lockedStatus; i++) { await sleep(500); try { lockedStatus = (await fetch(`http://127.0.0.1:${HPORT + 1}/`)).status; } catch {} }
  locked.kill('SIGTERM');
  await sleep(500);
  check('Hosted: portal locked without DASHBOARD_TOKEN', lockedStatus === 503);

  // ---------- 5) FIRST START ON RAILWAY: setup page + contract deploys itself ----------
  console.log('===== 5) FIRST START (setup page, auto-deploy) =====');
  const runFor = async (extraEnv, port, until, maxMs = 20000) => {
    const p = spawn('node', [path.join(ROOT, 'bot.js')], { env: { ...henv, PORT: String(port), ...extraEnv }, cwd: ROOT });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs && !(await until(() => out))) await sleep(500);
    const alive = p.exitCode === null;
    p.kill('SIGTERM');
    await sleep(600);
    return { out, alive };
  };
  // a) variables missing → setup page, stays alive (no restart loop), shows names but never values
  let setupHealth = null; let setupPage = '';
  const sm = await runFor({ PRIVATE_KEY: '' }, HPORT + 12, async () => {
    try { setupHealth = await (await fetch(`http://127.0.0.1:${HPORT + 12}/health`)).json(); setupPage = await (await fetch(`http://127.0.0.1:${HPORT + 12}/`)).text(); } catch {}
    return !!setupHealth;
  });
  check('Setup: missing variables give a setup page, not a crash loop', sm.alive && setupHealth?.ok === true && setupPage.includes('PRIVATE_KEY') && setupPage.includes('missing'));
  check('Setup: page never shows variable values', !setupPage.includes(henv.RPC_URL) && !setupPage.includes(henv.DASHBOARD_TOKEN));
  // b) no CONTRACT_ADDRESS and no volume → refuses to deploy, stays up
  const nv = await runFor({ CONTRACT_ADDRESS: '', RAILWAY_VOLUME_MOUNT_PATH: '' }, HPORT + 13, async (o) => /Add a Railway volume/.test(o()));
  check('Auto-deploy: refused without a volume', /Add a Railway volume/.test(nv.out) && nv.alive);
  // c) no CONTRACT_ADDRESS with a volume → deploys, saves, then reuses on restart
  fs.rmSync(volume, { recursive: true, force: true });
  const ad = await runFor({ CONTRACT_ADDRESS: '' }, HPORT + 14, async (o) => /Mode: ALERT/.test(o()), 40000);
  let savedC = null;
  try { savedC = JSON.parse(fs.readFileSync(path.join(volume, 'contract.json'), 'utf8')); } catch {}
  const deployedOwner = savedC ? await new ethers.Contract(savedC.address, ['function owner() view returns (address)'], provider).owner() : null;
  check('Auto-deploy: contract deployed and saved on the volume', /FlashBot deployed at/.test(ad.out) && savedC && deployedOwner === botWallet.address);
  check('Auto-deploy: bot starts with the new contract', /Mode: ALERT/.test(ad.out));
  const re = await runFor({ CONTRACT_ADDRESS: '' }, HPORT + 15, async (o) => /Mode: ALERT/.test(o()), 40000);
  check('Auto-deploy: restart reuses the saved contract', /Using FlashBot contract/.test(re.out) && !/FlashBot deployed at/.test(re.out));
  fs.rmSync(volume, { recursive: true, force: true });

  console.log('\n===== TRADES =====');
  for (const t of traded) console.log(`${t.type.padEnd(4)} ${t.route} | ${t.size} | net $${t.netUsd.toFixed(2)}`);
  for (const p of st?.payouts || []) console.log(`payout ${p.amount.toFixed(2)} ${p.token} from ${p.from} (${p.reason})`);
  for (const g of st?.gasTopups || []) console.log(`gas top-up +${g.eth.toFixed(4)} ETH from ${g.token}`);
  console.log(`Telegram messages: ${tgMessages.length}`);
  console.log(`Dashboard totals: profit $${st?.stats.profitUsd.toFixed(2)} | trades ${st?.stats.trades} | gas $${st?.stats.gasUsd.toFixed(2)}`);
  console.log('\n===== RESULTS =====');
  let ok = true;
  for (const [n, p, e] of results) { console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${e ? '  (' + e + ')' : ''}`); ok = ok && p; }

  fs.rmSync(cfgPath, { force: true });
  fs.rmSync(cfg.dataDir, { recursive: true, force: true });
  tg.close();
  await server.close();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
