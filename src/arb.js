// Arbitrage engine: finds 2-hop and 3-hop (triangular) price gaps locally, then sizes them exactly on-chain.
const { ethers, lc } = require('./util');

class ArbEngine {
  constructor({ cfg, markets, bot, executor, store, risk }) {
    Object.assign(this, { cfg, markets, bot, executor, store, risk });
    this.niche = null; // set by bot.js
    this.bases = cfg.baseTokens.map((t) => ({ ...t, address: lc(t.address) }));
  }

  routeLabel(base, legs) {
    return [this.markets.sym(base.address), ...legs.map((l) => `→[${l.pool.dex} ${l.pool.feeLabel}] ${this.markets.sym(l.tokenOut)}`)].join(' ');
  }

  findCandidates() {
    const m = this.markets;
    const all = [...m.tokens.keys()];
    const out = [];
    for (const B of this.bases) {
      const b = B.address;
      // 2-hop: buy on one pool, sell on another pool of the same pair
      for (const t of all) {
        if (t === b) continue;
        let best = null;
        for (const p1 of m.poolsFor(b, t)) {
          for (const p2 of m.poolsFor(t, b)) {
            if (p1.id === p2.id) continue;
            const edge = m.rate(p1, b) * m.rate(p2, t);
            if (!best || edge > best.edge) best = { edge, legs: [{ pool: p1, tokenOut: t }, { pool: p2, tokenOut: b }] };
          }
        }
        if (best) out.push({ base: B, ...best });
      }
      // 3-hop: base -> X -> Y -> base
      if (this.cfg.arb.triangular) {
        for (const x of all) {
          if (x === b) continue;
          const h1 = m.bestPool(b, x);
          if (!h1) continue;
          for (const y of all) {
            if (y === b || y === x) continue;
            const h2 = m.bestPool(x, y);
            const h3 = h2 && m.bestPool(y, b);
            if (!h3) continue;
            out.push({
              base: B,
              edge: h1.rate * h2.rate * h3.rate,
              legs: [{ pool: h1.pool, tokenOut: x }, { pool: h2.pool, tokenOut: y }, { pool: h3.pool, tokenOut: b }],
            });
          }
        }
      }
    }
    out.sort((a, b) => b.edge - a.edge);
    return out;
  }

  async size(c) {
    const hops = c.legs.map((l) => this.markets.hop(l.pool, l.tokenOut));
    const tries = await Promise.all(
      c.base.loanSizes.map(async (size) => {
        const amount = ethers.parseUnits(String(size), c.base.decimals);
        try {
          const profit = await this.bot.executeArb.staticCall(c.base.address, amount, hops, 0n);
          return { size, amount, profit };
        } catch {
          return null; // not profitable at this size (or pool can't take it)
        }
      })
    );
    const ok = tries.filter((t) => t && t.profit > 0n).sort((a, b) => (b.profit > a.profit ? 1 : -1));
    return ok[0] ? { ...ok[0], hops } : null;
  }

  async cycle() {
    const s = this.store.state;
    const cands = this.findCandidates();
    s.spreads = cands.slice(0, 15).map((c) => ({
      route: this.routeLabel(c.base, c.legs),
      spreadPct: (c.edge - 1) * 100,
      hops: c.legs.length,
    }));
    const min = 1 + this.cfg.arb.minSpreadPct / 100;
    const key = (c) => `arb:${c.legs.map((l) => l.pool.id).join('>')}`;
    const top = cands.filter((c) => c.edge >= min && !this.risk.isBlacklisted(key(c))).slice(0, this.cfg.arb.maxCandidates);
    s.stats.candidates += top.length;

    for (const c of top) {
      const best = await this.size(c);
      if (!best) continue;
      const usd = Number(ethers.formatUnits(best.profit, c.base.decimals)) * (this.markets.priceUsd.get(c.base.address) || 0);
      this.niche?.recordArb({ base: c.base, legs: c.legs, usd, block: s.status.block });
      const nk = this.niche?.keyFromPools(c.legs.map((l) => l.pool));
      await this.executor.handle({
        noTrade: !!(nk && this.niche.c.tradeOnlyTargets && this.niche.verdictFor(nk) !== 'target'),
        type: 'arb',
        key: key(c),
        fn: 'executeArb',
        args: [c.base.address, best.amount, best.hops],
        profitRaw: best.profit,
        token: c.base,
        route: this.routeLabel(c.base, c.legs),
        size: `${best.size} ${c.base.symbol}`,
        minNet: this.cfg.arb.minNetProfitUsd,
        share: this.cfg.arb.minProfitShare,
      });
    }
  }
}

module.exports = { ArbEngine };
