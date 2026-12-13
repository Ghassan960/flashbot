// Aave V3 liquidation engine: tracks borrowers, watches health factors, and liquidates with a flash loan.
const { ethers, ABI, multicall, lc, short } = require('./util');

const ONE = 10n ** 18n;

class LiquidationEngine {
  constructor({ cfg, provider, mc, markets, bot, executor, store, risk }) {
    Object.assign(this, { cfg, provider, mc, markets, bot, executor, store, risk });
    this.niche = null; // set by bot.js once markets are discovered
    this.lc = cfg.liquidations;
    this.users = new Map(); // address -> { hf, debtUsd, collUsd, checkedAt }
    this.reserves = []; // [{address, decimals, bonus}]
    this.cursor = 0;
    this.lastLogBlock = 0;
    this.busy = false;
  }

  async init() {
    const ap = new ethers.Contract(this.cfg.aavePoolAddressesProvider, ABI.addressesProvider, this.provider);
    this.poolAddr = lc(await ap.getPool());
    this.dataProviderAddr = lc(await ap.getPoolDataProvider());
    this.oracleAddr = lc(await ap.getPriceOracle());
    this.aave = new ethers.Contract(this.poolAddr, ABI.aavePool, this.provider);

    const list = (await this.aave.getReservesList()).map(lc);
    const confs = await multicall(this.mc, list.map((a) => ({
      target: this.dataProviderAddr, iface: ABI.dataProvider, fn: 'getReserveConfigurationData', args: [a],
    })));
    const syms = await multicall(this.mc, list.map((a) => ({ target: a, iface: ABI.erc20, fn: 'symbol' })));
    this.reserves = list.map((a, i) => ({
      address: a,
      symbol: syms[i] ? syms[i][0] : a.slice(0, 8),
      decimals: confs[i] ? Number(confs[i].decimals) : 18,
      bonus: confs[i] ? Number(confs[i].liquidationBonus) / 10000 : 1.05,
    }));
    await this.refreshPrices();

    const latest = await this.provider.getBlockNumber();
    this.lastLogBlock = latest;
    if (!this.lc.enabled) return; // prices only
    const from = Math.max(0, latest - (this.lc.lookbackBlocks || 0));
    await this.scanBorrowers(from, latest, true);
    this.store.log(`Aave: ${this.reserves.length} reserves, ${this.users.size} borrowers found in last ${latest - from} blocks`);
  }

  async refreshPrices() {
    const px = await multicall(this.mc, this.reserves.map((r) => ({
      target: this.oracleAddr, iface: ABI.oracle, fn: 'getAssetPrice', args: [r.address],
    })));
    this.prices = new Map();
    this.reserves.forEach((r, i) => { if (px[i]) this.prices.set(r.address, Number(px[i][0]) / 1e8); });
    this.markets.setOraclePrices(this.prices);
  }

  // Read Borrow + LiquidationCall events in chunks (shrinks chunk size if the RPC refuses a range).
  // history=true: the startup look-back, used only to size each liquidation market and its competitors.
  async scanBorrowers(from, to, history = false) {
    const borrowT = ABI.aavePool.getEvent('Borrow').topicHash;
    const liqT = ABI.aavePool.getEvent('LiquidationCall').topicHash;
    let chunk = this.lc.logChunkBlocks || 50000;
    let start = from;
    const liqs = [];
    while (start <= to) {
      const end = Math.min(to, start + chunk - 1);
      try {
        const logs = await this.provider.getLogs({ address: this.poolAddr, topics: [[borrowT, liqT]], fromBlock: start, toBlock: end });
        for (const l of logs) {
          const ev = ABI.aavePool.parseLog(l);
          if (ev.name === 'Borrow') {
            const u = lc(ev.args.onBehalfOf);
            if (!this.users.has(u)) this.users.set(u, { hf: null, debtUsd: 0, collUsd: 0 });
          } else liqs.push({ ev, l });
        }
        start = end + 1;
      } catch (e) {
        if (chunk <= 500) throw e;
        chunk = Math.floor(chunk / 4);
      }
    }
    if (!this.niche) { this._pendingHistory = (this._pendingHistory || []).concat(liqs); return; }
    await this._feedNiche(liqs, history);
  }

  // Connect the niche finder and replay the start-up look-back into it
  async attachNiche(niche) {
    this.niche = niche;
    const h = this._pendingHistory || [];
    this._pendingHistory = [];
    await this._feedNiche(h, true);
  }

  async _feedNiche(liqs, history) {
    {
      for (const { ev, l } of liqs) {
        const debt = this.reserves.find((r) => r.address === lc(ev.args.debtAsset));
        const coll = this.reserves.find((r) => r.address === lc(ev.args.collateralAsset));
        if (!debt || !coll) continue;
        const usd = (Number(ev.args.debtToCover) / 10 ** debt.decimals) * (this.prices.get(debt.address) || 0) * (coll.bonus - 1);
        await this.niche.onLiquidationEvent({
          user: ev.args.user, collSym: coll.symbol, debtSym: debt.symbol, usd, liquidator: ev.args.liquidator,
          block: l.blockNumber, txHash: l.transactionHash, history,
        });
      }
    }
  }

  async cycle() {
    if (this.busy) return;
    this.busy = true;
    const s = this.store.state;
    try {
      const latest = await this.provider.getBlockNumber();
      if (latest > this.lastLogBlock) {
        await this.scanBorrowers(this.lastLogBlock + 1, latest);
        this.lastLogBlock = latest;
      }
      s.status.users = this.users.size;

      // Check risky users every cycle, plus a rotating slice of everyone else
      const all = [...this.users.keys()];
      const hot = all.filter((u) => { const h = this.users.get(u).hf; return h === null || h < 1.1; });
      const slice = all.slice(this.cursor, this.cursor + (this.lc.batchPerCycle || 2000));
      this.cursor = this.cursor + slice.length >= all.length ? 0 : this.cursor + slice.length;
      const toCheck = [...new Set([...hot, ...slice])];

      const res = await multicall(this.mc, toCheck.map((u) => ({
        target: this.poolAddr, iface: ABI.aavePool, fn: 'getUserAccountData', args: [u],
      })));
      s.stats.liqChecks += toCheck.length;
      const liquidatable = [];
      toCheck.forEach((u, i) => {
        const r = res[i];
        if (!r) return;
        const debtUsd = Number(r.totalDebtBase) / 1e8;
        const hf = r.totalDebtBase === 0n ? Infinity : Number((r.healthFactor * 10000n) / ONE) / 10000;
        this.users.set(u, { hf, debtUsd, collUsd: Number(r.totalCollateralBase) / 1e8, checkedAt: Date.now() });
        if (r.totalDebtBase > 0n && r.healthFactor < ONE) liquidatable.push({ user: u, hf, debtUsd });
      });

      s.watchlist = [...this.users.entries()]
        .filter(([, v]) => v.debtUsd > 0 && Number.isFinite(v.hf))
        .sort((a, b) => a[1].hf - b[1].hf)
        .slice(0, this.lc.watchlistSize || 25)
        .map(([u, v]) => ({ user: u, hf: v.hf, debtUsd: v.debtUsd, collUsd: v.collUsd }));
      s.stats.liquidatable = liquidatable.length;

      this.niche?.liquidatableNow(new Set(liquidatable.map((x) => x.user)), latest);
      this.block = latest;
      liquidatable.sort((a, b) => b.debtUsd - a.debtUsd);
      for (const l of liquidatable.slice(0, 5)) await this.tryLiquidate(l);
    } catch (e) {
      this.store.log(`Liquidation cycle error: ${e.shortMessage || e.message}`);
    } finally {
      this.busy = false;
    }
  }

  async tryLiquidate({ user, hf }) {
    if (this.risk.isBlacklisted(`liq:${user}`)) return;
    const data = await multicall(this.mc, this.reserves.map((r) => ({
      target: this.dataProviderAddr, iface: ABI.dataProvider, fn: 'getUserReserveData', args: [r.address, user],
    })));
    const coll = [];
    const debt = [];
    this.reserves.forEach((r, i) => {
      const d = data[i];
      if (!d) return;
      const px = this.prices.get(r.address) || 0;
      if (d.currentATokenBalance > 0n && d.usageAsCollateralEnabled) {
        coll.push({ ...r, amount: d.currentATokenBalance, usd: (Number(d.currentATokenBalance) / 10 ** r.decimals) * px });
      }
      const owed = d.currentVariableDebt + d.currentStableDebt;
      if (owed > 0n) debt.push({ ...r, amount: owed, usd: (Number(owed) / 10 ** r.decimals) * px });
    });
    if (!coll.length || !debt.length) return;
    coll.sort((a, b) => b.usd - a.usd);
    debt.sort((a, b) => b.usd - a.usd);
    const c = coll[0];
    const d = debt[0];

    // Aave allows 50% of the debt normally, 100% when health factor < 0.95
    let cover = hf < 0.95 ? d.amount : d.amount / 2n;
    // Don't cover more debt than the collateral (incl. bonus) can pay for
    const maxByColl = c.usd / c.bonus;
    if (d.usd * (hf < 0.95 ? 1 : 0.5) > maxByColl && d.usd > 0) {
      cover = (d.amount * BigInt(Math.floor((maxByColl / d.usd) * 1e6))) / 1000000n;
    }
    if (cover === 0n) return;
    const coverShare = Number((cover * 10000n) / d.amount) / 10000;
    const nk = this.niche?.liqKey(c.symbol, d.symbol);
    this.niche?.seenLiquidatable({ user, block: this.block, collSym: c.symbol, debtSym: d.symbol, usd: d.usd * coverShare * (c.bonus - 1) });

    const route = this.markets.route(c.address, d.address);
    const label = `${short(user)} HF ${hf.toFixed(3)} | ${this.markets.sym(c.address)}→${this.markets.sym(d.address)}`;
    if (!route) {
      this.store.log(`Liquidatable ${label} but no swap route (add ${this.markets.sym(c.address)} to tradeTokens)`);
      return;
    }

    let profit;
    try {
      profit = await this.bot.executeLiquidation.staticCall(c.address, d.address, user, cover, route.hops, 0n);
    } catch (e) {
      this.store.log(`Liquidation sim failed for ${label}: ${e.shortMessage || e.reason || 'reverted'}`);
      return;
    }
    if (profit <= 0n) return;
    const debtTok = { address: d.address, decimals: d.decimals };
    await this.executor.handle({
      type: 'liq',
      key: `liq:${user}`,
      fn: 'executeLiquidation',
      args: [c.address, d.address, user, cover, route.hops],
      profitRaw: profit,
      token: debtTok,
      route: `${label}${route.label}`,
      size: `${ethers.formatUnits(cover, d.decimals)} ${this.markets.sym(d.address)}`,
      minNet: this.lc.minNetProfitUsd,
      share: this.lc.minProfitShare,
      noTrade: !!(nk && this.niche.c.tradeOnlyTargets && this.niche.verdictFor(nk) !== 'target'),
    });
  }

}

module.exports = { LiquidationEngine };
