// Finds pools on every DEX, refreshes their prices in one batched call, and does all price maths locally.
const { ABI, multicall, lc } = require('./util');

const HOP_KIND = { v2: 0, camelot: 1, v3: 2 };
const Q96 = 2 ** 96;

class Markets {
  constructor(cfg, mc, log) {
    this.cfg = cfg;
    this.mc = mc;
    this.log = log;
    this.tokens = new Map(); // address -> {symbol, address, decimals}
    for (const t of [...cfg.baseTokens, ...cfg.tradeTokens]) this.tokens.set(lc(t.address), { ...t, address: lc(t.address) });
    this.pools = [];
    this.byPair = new Map(); // "in>out" -> [pool]
    this.priceUsd = new Map(); // token -> USD per whole token
  }

  // Add tokens found at runtime (e.g. every Aave reserve) so they can be traded and sold.
  addTokens(list) {
    let n = 0;
    for (const t of list) {
      const a = lc(t.address);
      if (!this.tokens.has(a)) { this.tokens.set(a, { ...t, address: a }); n++; }
    }
    return n;
  }

  // ---------- discovery ----------
  async discover() {
    const toks = [...this.tokens.values()];
    const calls = [];
    const meta = [];
    for (let i = 0; i < toks.length; i++) {
      for (let j = i + 1; j < toks.length; j++) {
        const a = toks[i].address;
        const b = toks[j].address;
        for (const dex of this.cfg.dexes) {
          if (dex.kind === 'v3') {
            for (const fee of dex.feeTiers) {
              calls.push({ target: dex.factory, iface: ABI.v3Factory, fn: 'getPool', args: [a, b, fee] });
              meta.push({ dex, fee, a, b });
            }
          } else {
            calls.push({ target: dex.factory, iface: ABI.v2Factory, fn: 'getPair', args: [a, b] });
            meta.push({ dex, a, b });
          }
        }
      }
    }
    const res = await multicall(this.mc, calls);
    const found = [];
    res.forEach((r, k) => {
      if (!r || r[0] === '0x0000000000000000000000000000000000000000') return;
      found.push({ address: lc(r[0]), ...meta[k] });
    });

    // token0 (+ stableSwap flag for Camelot)
    const infoCalls = [];
    for (const p of found) {
      const iface = p.dex.kind === 'v3' ? ABI.v3Pool : p.dex.kind === 'camelot' ? ABI.camelotPair : ABI.v2Pair;
      infoCalls.push({ target: p.address, iface, fn: 'token0' });
      if (p.dex.kind === 'camelot') infoCalls.push({ target: p.address, iface, fn: 'stableSwap' });
    }
    const info = await multicall(this.mc, infoCalls);
    let k = 0;
    const seen = new Set();
    this.pools = [];
    for (const p of found) {
      const t0 = info[k++];
      const stable = p.dex.kind === 'camelot' ? info[k++] : null;
      if (!t0 || seen.has(p.address)) continue;
      if (stable && stable[0]) continue; // skip Camelot stable pairs (different maths)
      seen.add(p.address);
      const { a, b } = p;
      const token0 = lc(t0[0]);
      const token1 = token0 === lc(a) ? lc(b) : lc(a);
      this.pools.push({
        id: `${p.dex.name}:${p.address}`,
        dex: p.dex.name,
        kind: p.dex.kind,
        hopKind: HOP_KIND[p.dex.kind],
        router: lc(p.dex.router),
        address: p.address,
        token0,
        token1,
        v3Fee: p.fee || 0,
        feeLabel: p.dex.kind === 'v3' ? `${p.fee / 10000}%` : p.dex.kind === 'camelot' ? 'dyn' : `${(p.dex.feeBps || 30) / 100}%`,
        fee0: p.dex.kind === 'v3' ? p.fee / 1e6 : (p.dex.feeBps || 30) / 1e4,
        fee1: p.dex.kind === 'v3' ? p.fee / 1e6 : (p.dex.feeBps || 30) / 1e4,
        price: null, // token1 per token0 (whole units)
        bal0: 0,
        bal1: 0,
        tvlUsd: 0,
      });
    }
    this.log(`Discovered ${this.pools.length} pools across ${this.cfg.dexes.length} exchanges for ${toks.length} tokens`);
  }

  // ---------- refresh (one batched RPC call) ----------
  async refresh() {
    const calls = [];
    for (const p of this.pools) {
      if (p.kind === 'v3') {
        calls.push({ target: p.address, iface: ABI.v3Pool, fn: 'slot0' });
        calls.push({ target: p.token0, iface: ABI.erc20, fn: 'balanceOf', args: [p.address] });
        calls.push({ target: p.token1, iface: ABI.erc20, fn: 'balanceOf', args: [p.address] });
      } else {
        calls.push({ target: p.address, iface: p.kind === 'camelot' ? ABI.camelotPair : ABI.v2Pair, fn: 'getReserves' });
      }
    }
    const res = await multicall(this.mc, calls);
    let k = 0;
    for (const p of this.pools) {
      const d0 = this.tokens.get(p.token0).decimals;
      const d1 = this.tokens.get(p.token1).decimals;
      if (p.kind === 'v3') {
        const s0 = res[k++];
        const b0 = res[k++];
        const b1 = res[k++];
        if (!s0 || !b0 || !b1) { p.price = null; continue; }
        const sq = Number(s0[0]) / Q96;
        p.price = sq * sq * 10 ** (d0 - d1);
        p.bal0 = Number(b0[0]) / 10 ** d0;
        p.bal1 = Number(b1[0]) / 10 ** d1;
      } else {
        const r = res[k++];
        if (!r || r[0] === 0n || r[1] === 0n) { p.price = null; continue; }
        p.bal0 = Number(r[0]) / 10 ** d0;
        p.bal1 = Number(r[1]) / 10 ** d1;
        p.price = p.bal1 / p.bal0;
        if (p.kind === 'camelot') { p.fee0 = Number(r[2]) / 1e5; p.fee1 = Number(r[3]) / 1e5; }
      }
    }
    this._derivePrices();
    this._index();
  }

  setOraclePrices(map) {
    for (const [addr, usd] of map) if (usd > 0) this.priceUsd.set(addr, usd);
  }

  // Fill in USD prices for tokens without an Aave oracle price, using the deepest pool against a priced token.
  _derivePrices() {
    for (let pass = 0; pass < 2; pass++) {
      for (const t of this.tokens.keys()) {
        if (this.priceUsd.has(t) && pass === 0) continue;
        let best = null;
        for (const p of this.pools) {
          if (!p.price) continue;
          const other = p.token0 === t ? p.token1 : p.token1 === t ? p.token0 : null;
          if (!other || !this.priceUsd.has(other)) continue;
          const depth = (p.token0 === t ? p.bal1 : p.bal0) * this.priceUsd.get(other);
          const px = p.token0 === t ? p.price * this.priceUsd.get(other) : this.priceUsd.get(other) / p.price;
          if (!best || depth > best.depth) best = { depth, px };
        }
        if (best && !this.priceUsd.has(t)) this.priceUsd.set(t, best.px);
      }
    }
    for (const p of this.pools) {
      const u0 = this.priceUsd.get(p.token0) || 0;
      const u1 = this.priceUsd.get(p.token1) || 0;
      p.tvlUsd = p.bal0 * u0 + p.bal1 * u1;
    }
  }

  _index() {
    this.byPair.clear();
    const min = this.cfg.arb.minPoolLiquidityUsd || 0;
    for (const p of this.pools) {
      if (!p.price || p.tvlUsd < min) continue;
      for (const [a, b] of [[p.token0, p.token1], [p.token1, p.token0]]) {
        const key = `${a}>${b}`;
        if (!this.byPair.has(key)) this.byPair.set(key, []);
        this.byPair.get(key).push(p);
      }
    }
    for (const list of this.byPair.values()) list.sort((x, y) => y.tvlUsd - x.tvlUsd);
  }

  activePools() {
    return this.pools.filter((p) => p.price && p.tvlUsd >= (this.cfg.arb.minPoolLiquidityUsd || 0)).length;
  }

  // Output (whole units) for 1 whole unit of tokenIn at the current mid price, after the pool fee.
  rate(p, tokenIn) {
    return tokenIn === p.token0 ? p.price * (1 - p.fee0) : (1 / p.price) * (1 - p.fee1);
  }

  poolsFor(a, b) {
    return this.byPair.get(`${a}>${b}`) || [];
  }

  bestPool(a, b, exclude) {
    let best = null;
    for (const p of this.byPair.get(`${a}>${b}`) || []) {
      if (exclude && exclude.has(p.id)) continue;
      const r = this.rate(p, a);
      if (!best || r > best.rate) best = { pool: p, rate: r };
    }
    return best;
  }

  // Best swap path from -> to: direct, or through one base token. Returns { hops, label, rate } or null.
  route(from, to) {
    from = lc(from); to = lc(to);
    if (from === to) return { hops: [], label: '', rate: 1 };
    const direct = this.bestPool(from, to);
    let best = direct ? { rate: direct.rate, legs: [{ pool: direct.pool, tokenOut: to }] } : null;
    for (const b of this.cfg.baseTokens.map((t) => lc(t.address))) {
      if (b === from || b === to) continue;
      const h1 = this.bestPool(from, b);
      const h2 = h1 && this.bestPool(b, to);
      if (h2) {
        const r = h1.rate * h2.rate;
        if (!best || r > best.rate) best = { rate: r, legs: [{ pool: h1.pool, tokenOut: b }, { pool: h2.pool, tokenOut: to }] };
      }
    }
    if (!best) return null;
    return {
      rate: best.rate,
      hops: best.legs.map((l) => this.hop(l.pool, l.tokenOut)),
      label: ` via ${best.legs.map((l) => l.pool.dex).join('+')}`,
    };
  }

  hop(pool, tokenOut) {
    return { kind: pool.hopKind, router: pool.router, tokenOut, fee: pool.v3Fee };
  }

  sym(addr) {
    return this.tokens.get(addr)?.symbol || addr.slice(0, 8);
  }
}

module.exports = { Markets };
