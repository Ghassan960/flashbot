/*
  Niche finder: learns where FlashBot can actually win.

  For every opportunity the bot detects it records what happened next:
    ours       FlashBot took it
    taken      another bot took it (a transaction that traded 2+ of the same pools, or a liquidation by someone else)
    moved      the gap closed through ordinary trading (no competing bot)
    unclaimed  nobody took it before it expired
    missed     a liquidation happened that FlashBot never flagged
  It also counts every competing arbitrage transaction it sees on the watched pools, and who sent it.

  An opportunity is "winnable" if it was ours, unclaimed, or stayed open for at least
  `minWindowBlocks` blocks after detection (enough time for FlashBot's transaction to land first).
  Niches are ranked by winnable dollars per day.
*/
const fs = require('fs');
const path = require('path');
const { ethers, lc } = require('./util');

const TOPIC = {
  v2Swap: ethers.id('Swap(address,uint256,uint256,uint256,uint256,address)'),
  v3Swap: ethers.id('Swap(address,address,int256,int256,uint160,uint128,int24)'),
};
const DAY = 86400e3;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

class NicheTracker {
  constructor({ cfg, provider, markets, store, wallet, botAddr, notify }) {
    Object.assign(this, { cfg, provider, markets, store, notify });
    this.c = {
      expireBlocks: 40, minWindowBlocks: 2, scanEveryBlocks: 8, maxTxLookups: 40,
      minSamples: 10, targetUsdPerDay: 1, watchUsdPerDay: 0.2, minWinnableShare: 0.3,
      tradeOnlyTargets: false, ...(cfg.niche || {}),
    };
    this.net = cfg.network || cfg.botName || 'chain';
    this.me = new Set([lc(wallet), lc(botAddr)]);
    this.file = path.join(cfg.dataDir || 'data', 'niches.json');
    this.niches = new Map();
    this.open = new Map(); // routeKey -> open arbitrage record
    this.liqSeen = new Map(); // user -> { block, key, label, usd, resolved }
    this.lastScanned = null;
    this.startedAt = Date.now();
    this._load();
    setInterval(() => this._save(), 60e3).unref?.();
  }

  // ---------- keys ----------
  keyFromPools(pools) {
    const sym = (a) => this.markets.sym(a);
    const toks = [...new Set(pools.flatMap((p) => [p.token0, p.token1]))];
    if (pools.length === 2 && toks.length === 2) {
      const pair = toks.map(sym).sort().join('/');
      const dexes = pools.map((p) => `${p.dex} ${p.feeLabel}`).sort();
      return { key: `arb|${this.net}|${pair}|${dexes.join(' ↔ ')}`, strategy: 'arbitrage', label: `${pair} · ${dexes.join(' ↔ ')}` };
    }
    const names = toks.map(sym).sort();
    const kind = toks.length === 3 ? 'triangle' : 'multi-step';
    return { key: `tri|${this.net}|${names.join('·')}`, strategy: kind, label: `${names.join(' · ')} loop` };
  }

  _niche(k) {
    if (!this.niches.has(k.key)) {
      this.niches.set(k.key, {
        key: k.key, label: k.label, strategy: k.strategy, network: this.net, firstSeen: Date.now(),
        samples: 0, value: 0, winnable: 0,
        outcomes: { ours: 0, taken: 0, moved: 0, unclaimed: 0, missed: 0 },
        winners: {}, fees: [], windows: [], botTxs: 0, history: { count: 0, value: 0 }, daily: {},
      });
    }
    return this.niches.get(k.key);
  }

  _resolve(k, { outcome, usd, window = null, winner = null, feeGwei = null }) {
    this._cache = null;
    const n = this._niche(k);
    n.samples++;
    n.value += usd;
    n.outcomes[outcome]++;
    if (window !== null) { n.windows.push(window); if (n.windows.length > 100) n.windows.shift(); }
    if (winner && !this.me.has(winner)) n.winners[winner] = (n.winners[winner] || 0) + 1;
    if (feeGwei !== null && winner && !this.me.has(winner)) { n.fees.push(feeGwei); if (n.fees.length > 100) n.fees.shift(); }
    const winnable = outcome === 'ours' || outcome === 'unclaimed'
      || ((outcome === 'taken' || outcome === 'moved') && window !== null && window >= this.c.minWindowBlocks);
    if (winnable) {
      n.winnable += usd;
      const d = dayKey();
      n.daily[d] = (n.daily[d] || 0) + usd;
    }
  }

  // ---------- arbitrage ----------
  // Called when the bot finds a route that is profitable after an exact on-chain simulation.
  recordArb({ base, legs, usd, block }) {
    const pools = legs.map((l) => l.pool);
    const routeKey = pools.map((p) => p.id).join('>');
    const cur = this.open.get(routeKey);
    if (cur && cur.closedAt === null) {
      cur.lastOpenBlock = block;
      cur.usd = Math.max(cur.usd, usd);
      return;
    }
    this.open.set(routeKey, {
      routeKey, k: this.keyFromPools(pools), base, legs, pools: new Set(pools.map((p) => p.address)),
      detectBlock: block, lastOpenBlock: block, closedAt: null, usd,
    });
  }

  _edge(rec) {
    let tokenIn = lc(rec.base.address);
    let edge = 1;
    for (const l of rec.legs) {
      if (!l.pool.price) return 0;
      edge *= this.markets.rate(l.pool, tokenIn);
      tokenIn = l.tokenOut;
    }
    return edge;
  }

  async onBlock(block) {
    if (!block) return;
    if (this.lastScanned === null) this.lastScanned = block - 1;
    const min = 1 + this.cfg.arb.minSpreadPct / 100;
    let pending = false;
    for (const rec of [...this.open.values()]) {
      if (rec.closedAt !== null) { pending = true; continue; }
      const stillOpen = this._edge(rec) >= min;
      if (rec.done) { // already counted as unclaimed; forget it once it closes
        if (!stillOpen) this.open.delete(rec.routeKey);
        continue;
      }
      if (stillOpen) {
        rec.lastOpenBlock = block;
        if (block - rec.detectBlock >= this.c.expireBlocks) {
          this._resolve(rec.k, { outcome: 'unclaimed', usd: rec.usd, window: block - rec.detectBlock });
          rec.done = true; // counted once, not again while the same gap stays open
        }
      } else {
        rec.closedAt = block;
        pending = true;
      }
    }
    if (block - this.lastScanned >= this.c.scanEveryBlocks || (pending && block > this.lastScanned)) {
      await this._scan(this.lastScanned + 1, block);
    }
  }

  // One log query over the watched pools: finds competing arbitrage transactions and settles closed opportunities.
  async _scan(from, to) {
    const active = this.markets.pools.filter((p) => p.price);
    const byAddr = new Map(active.map((p) => [p.address, p]));
    const txs = new Map(); // hash -> { block, pools:Set }
    for (let i = 0; i < active.length; i += 100) {
      const logs = await this.provider.getLogs({
        address: active.slice(i, i + 100).map((p) => p.address),
        topics: [[TOPIC.v2Swap, TOPIC.v3Swap]],
        fromBlock: from, toBlock: to,
      });
      for (const l of logs) {
        const t = txs.get(l.transactionHash) || { block: l.blockNumber, pools: new Set() };
        t.pools.add(lc(l.address));
        txs.set(l.transactionHash, t);
      }
    }
    // Multi-pool transactions = arbitrage bots (or FlashBot itself)
    const bots = [...txs.entries()].filter(([, t]) => t.pools.size >= 2);
    let lookups = 0;
    for (const [hash, t] of bots) {
      if (lookups++ >= this.c.maxTxLookups) break;
      let tx = null;
      try { tx = await this.provider.getTransaction(hash); } catch { /* ignore */ }
      t.from = tx ? lc(tx.from) : null;
      t.to = tx?.to ? lc(tx.to) : null;
      t.ours = (t.from && this.me.has(t.from)) || (t.to && this.me.has(t.to));
      t.fee = tx?.maxPriorityFeePerGas != null ? Number(ethers.formatUnits(tx.maxPriorityFeePerGas, 'gwei')) : null;
      if (!t.ours) {
        const k = this.keyFromPools([...t.pools].map((a) => byAddr.get(a)).filter(Boolean));
        const n = this._niche(k);
        n.botTxs++;
        const id = t.to || t.from; // bots are identified by the contract they call
        if (id) n.winners[id] = (n.winners[id] || 0) + 0; // active here; wins are counted when they take our opportunities
      }
    }
    // Settle opportunities that closed inside this range
    for (const rec of [...this.open.values()]) {
      if (rec.closedAt === null || rec.closedAt > to) continue;
      const hit = bots.find(([, t]) => t.block >= rec.detectBlock && t.block <= rec.closedAt
        && [...t.pools].filter((a) => rec.pools.has(a)).length >= 2);
      if (hit) {
        const [, t] = hit;
        this._resolve(rec.k, {
          outcome: t.ours ? 'ours' : 'taken', usd: rec.usd, window: t.block - rec.detectBlock,
          winner: t.to && !t.ours ? t.to : t.from, feeGwei: t.fee,
        });
      } else {
        this._resolve(rec.k, { outcome: 'moved', usd: rec.usd, window: rec.closedAt - rec.detectBlock });
      }
      this.open.delete(rec.routeKey);
    }
    this.lastScanned = to;
  }

  // ---------- liquidations ----------
  liqKey(collSym, debtSym) {
    return { key: `liq|${this.net}|Aave|${collSym}→${debtSym}`, strategy: 'liquidation', label: `Aave ${collSym} → ${debtSym}` };
  }

  seenLiquidatable({ user, block, collSym, debtSym, usd }) {
    const u = lc(user);
    const cur = this.liqSeen.get(u);
    if (cur) {
      if (!cur.resolved && block - cur.block >= this.c.expireBlocks) {
        this._resolve(cur.k, { outcome: 'unclaimed', usd: cur.usd, window: block - cur.block });
        cur.resolved = true;
      }
      return;
    }
    this.liqSeen.set(u, { block, k: this.liqKey(collSym, debtSym), usd, resolved: false });
  }

  // Users that were liquidatable but no longer are. If no liquidation event shows up within a few
  // blocks (the event log is read separately), the price recovered: outcome "moved".
  liquidatableNow(users, block) {
    for (const [u, s] of this.liqSeen) {
      if (users.has(u)) { s.goneAt = undefined; continue; }
      if (s.goneAt === undefined) { s.goneAt = block; continue; }
      if (block - s.goneAt < 3) continue;
      if (!s.resolved) this._resolve(s.k, { outcome: 'moved', usd: s.usd, window: s.goneAt - s.block });
      this.liqSeen.delete(u);
    }
  }

  // ev: { user, collSym, debtSym, usd (bonus value), liquidator, block, txHash, history }
  async onLiquidationEvent(ev) {
    const k = this.liqKey(ev.collSym, ev.debtSym);
    const liquidator = lc(ev.liquidator);
    if (ev.history) {
      const n = this._niche(k);
      n.history.count++;
      n.history.value += ev.usd;
      n.winners[liquidator] = (n.winners[liquidator] || 0) + 1;
      return;
    }
    let feeGwei = null;
    try {
      const tx = await this.provider.getTransaction(ev.txHash);
      if (tx?.maxPriorityFeePerGas != null) feeGwei = Number(ethers.formatUnits(tx.maxPriorityFeePerGas, 'gwei'));
    } catch { /* ignore */ }
    const seen = this.liqSeen.get(lc(ev.user));
    const ours = this.me.has(liquidator);
    if (seen && !seen.resolved) {
      this._resolve(seen.k, { outcome: ours ? 'ours' : 'taken', usd: ev.usd, window: ev.block - seen.block, winner: liquidator, feeGwei });
      this.liqSeen.delete(lc(ev.user));
    } else if (!seen) {
      this._resolve(k, { outcome: ours ? 'ours' : 'missed', usd: ev.usd, winner: liquidator, feeGwei });
    }
  }

  // ---------- results ----------
  verdict(n, perDay, share) {
    if (n.samples < this.c.minSamples) return 'collecting';
    if (perDay >= this.c.targetUsdPerDay && share >= this.c.minWinnableShare) return 'target';
    if (perDay >= this.c.watchUsdPerDay) return 'watch';
    return 'ignore';
  }

  verdictFor(k) {
    const r = this.summary().find((x) => x.key === k.key);
    return r ? r.verdict : 'collecting';
  }

  summary() {
    if (this._cache && Date.now() - this._cache.t < 3000) return this._cache.v;
    const v = this._summary();
    this._cache = { t: Date.now(), v };
    return v;
  }

  _summary() {
    const out = [];
    for (const n of this.niches.values()) {
      // Per-day figures never extrapolate: during the first day they show the total so far.
      const days = Math.max((Date.now() - n.firstSeen) / DAY, 1);
      const wins = Object.values(n.winners).reduce((a, b) => a + b, 0);
      const comp = Object.entries(n.winners).filter(([a]) => !this.me.has(a));
      const top = comp.sort((a, b) => b[1] - a[1])[0];
      const perDay = n.winnable / days;
      const share = n.value ? n.winnable / n.value : 0;
      out.push({
        key: n.key, label: n.label, strategy: n.strategy, network: n.network,
        samples: n.samples, oppsPerDay: n.samples / days, valuePerDay: n.value / days, winnablePerDay: perDay,
        winnableShare: share, outcomes: n.outcomes,
        takenShare: n.samples ? n.outcomes.taken / n.samples : 0,
        competitors: comp.length, topWinner: top ? top[0] : null, topShare: top && wins ? top[1] / wins : 0,
        botTxsPerDay: n.botTxs / days, medianFeeGwei: median(n.fees), medianWindow: median(n.windows),
        history: n.history, verdict: this.verdict(n, perDay, share), daily: n.daily,
      });
    }
    const rank = { target: 0, watch: 1, collecting: 2, ignore: 3 };
    return out.sort((a, b) => rank[a.verdict] - rank[b.verdict] || b.winnablePerDay - a.winnablePerDay || b.valuePerDay - a.valuePerDay);
  }

  // Last `days` days of winnable USD for the top n niches (for the portal chart)
  topSeries(n = 5, days = 14) {
    const top = this.summary().filter((x) => x.winnablePerDay > 0).slice(0, n);
    const keys = [];
    for (let i = days - 1; i >= 0; i--) keys.push(dayKey(Date.now() - i * DAY));
    return { days: keys, series: top.map((t) => ({ label: t.label, values: keys.map((d) => Number((t.daily[d] || 0).toFixed(4))) })) };
  }

  telegramTop(n = 3) {
    const top = this.summary().filter((x) => x.verdict === 'target' || x.verdict === 'watch').slice(0, n);
    if (!top.length) return 'Niches: still collecting data';
    return ['🎯 <b>Best niches</b>', ...top.map((t, i) => `${i + 1}. ${t.label}: $${t.winnablePerDay.toFixed(2)}/day winnable (${t.verdict})`)].join('\n');
  }

  _save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify({ niches: [...this.niches.values()], savedAt: Date.now() }));
    } catch (e) { this.store.log(`Niche save error: ${e.message}`); }
  }

  _load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const n of d.niches || []) this.niches.set(n.key, n);
    } catch { /* first run */ }
  }
}

module.exports = { NicheTracker };
