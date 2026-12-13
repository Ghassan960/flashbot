// Autopilot: tracks contract holdings, keeps the gas wallet topped up, pays profits out, sends daily summaries.
const { ethers, ABI, multicall, lc, short } = require('./util');

class Autopilot {
  constructor({ cfg, provider, wallet, bot, mc, markets, store, notify, executor, risk, trade }) {
    Object.assign(this, { cfg, provider, wallet, bot, mc, markets, store, notify, executor, risk, trade });
    this.p = cfg.autopilot;
    this.busy = false;
    this.lastSummaryDay = null;
    this.botAddr = null;
  }

  token(sym) {
    return this.cfg.baseTokens.find((t) => t.symbol === sym);
  }

  payoutToken() {
    const sym = this.p.payout.token || 'USDC';
    const t = [...this.markets.tokens.values()].find((x) => x.symbol === sym);
    if (!t) throw new Error(`payout token ${sym} not in token list`);
    return t;
  }

  // Balances the contract holds, valued in USD
  async refreshHoldings() {
    this.botAddr = this.botAddr || lc(await this.bot.getAddress());
    const toks = [...this.markets.tokens.values()];
    const res = await multicall(this.mc, toks.map((t) => ({ target: t.address, iface: ABI.erc20, fn: 'balanceOf', args: [this.botAddr] })));
    const list = [];
    toks.forEach((t, i) => {
      const raw = res[i] ? res[i][0] : 0n;
      if (raw === 0n) return;
      const amount = Number(ethers.formatUnits(raw, t.decimals));
      list.push({ ...t, raw, amount, usd: amount * (this.markets.priceUsd.get(t.address) || 0) });
    });
    list.sort((a, b) => b.usd - a.usd);
    const s = this.store.state;
    s.holdings = list.map(({ symbol, amount, usd }) => ({ symbol, amount, usd }));
    s.status.holdingsUsd = list.reduce((a, h) => a + h.usd, 0);
    return list;
  }

  async cycle() {
    if (this.busy) return;
    this.busy = true;
    try {
      const holdings = await this.refreshHoldings();
      const s = this.store.state;
      s.status.ethBalance = ethers.formatEther(await this.provider.getBalance(this.wallet.address));

      if (this.trade && !s.status.paused) {
        if (this.p.gasTopUp.enabled) await this.gasTopUp(holdings);
        const pay = this.p.payout;
        if (pay.enabled && pay.address && s.status.holdingsUsd >= pay.minUsd) await this.payout('auto');
      }
      this.lowGasWarning();
      this.dailySummary();
    } catch (e) {
      this.store.log(`Autopilot error: ${e.shortMessage || e.message}`);
    } finally {
      this.busy = false;
    }
  }

  lowGasWarning() {
    const eth = Number(this.store.state.status.ethBalance || 0);
    if (eth < this.p.gasTopUp.minEth) {
      this.store.state.status.lowGas = true;
      this.notify.send(`⛽ Gas wallet low: ${eth.toFixed(5)} ETH. Send ETH (Arbitrum) to ${this.wallet.address}`, { throttleKey: 'lowgas', throttleMs: 3 * 3600e3 });
    } else this.store.state.status.lowGas = false;
  }

  // If the bot wallet's ETH is low, convert some profit into ETH.
  async gasTopUp(holdings) {
    const g = this.p.gasTopUp;
    const bal = Number(this.store.state.status.ethBalance);
    if (bal >= g.minEth) return;
    const weth = this.token('WETH');
    const ethUsd = this.executor.ethUsd();
    if (!ethUsd) return;
    const needUsd = (g.targetEth - bal) * ethUsd * 1.03;
    const src = holdings.find((h) => h.address === lc(weth.address) && h.usd >= needUsd)
      || holdings.find((h) => h.usd >= needUsd && this.markets.route(h.address, weth.address));
    if (!src) return; // not enough profit yet; lowGasWarning() tells the owner

    const amountIn = ethers.parseUnits((needUsd / (src.usd / src.amount)).toFixed(src.decimals > 8 ? 8 : src.decimals), src.decimals);
    const isWeth = src.address === lc(weth.address);
    const route = isWeth ? { hops: [], rate: 1 } : this.markets.route(src.address, weth.address);
    const expectedEth = isWeth ? amountIn : ethers.parseEther(((Number(ethers.formatUnits(amountIn, src.decimals))) * route.rate).toFixed(12));
    const minEth = (expectedEth * BigInt(Math.round((1 - this.p.maxSlippagePct / 100) * 1000))) / 1000n;

    await this.executor.exclusive(async () => {
      try {
        const tx = await this.bot.fundGas(src.address, amountIn, route.hops, isWeth ? amountIn : minEth);
        const rc = await tx.wait();
        const ev = rc.logs.map((l) => { try { return ABI.flashBot.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'GasFunded');
        const eth = ev ? Number(ethers.formatEther(ev.args.ethOut)) : 0;
        this.store.gasTopup({ token: src.symbol, amount: Number(ethers.formatUnits(amountIn, src.decimals)), eth, tx: tx.hash });
        this.store.log(`GAS TOP-UP: ${src.symbol} → ${eth.toFixed(5)} ETH (${tx.hash})`);
        this.notify.send(`⛽ Gas topped up with profit: +${eth.toFixed(5)} ETH (from ${src.symbol})`);
      } catch (e) {
        this.bot.runner?.reset?.();
        this.store.log(`Gas top-up failed: ${e.shortMessage || e.message}`);
      }
    });
  }

  // Convert everything to the payout token and send it to the payout address.
  async payout(reason = 'manual') {
    const pay = this.p.payout;
    if (!pay.address) return { ok: false, error: 'No payout address set (PAYOUT_ADDRESS in .env)' };
    if (!this.trade) return { ok: false, error: 'Payouts only run in trade mode' };
    const holdings = await this.refreshHoldings();
    const out = this.payoutToken();
    let total = 0;
    const parts = [];
    await this.executor.exclusive(async () => {
      // 1) convert every other token worth more than dustUsd
      for (const h of holdings) {
        if (h.address === out.address || h.usd < pay.dustUsd) continue;
        const route = this.markets.route(h.address, out.address);
        if (!route) { this.store.log(`Payout: no route ${h.symbol}→${out.symbol}, kept in contract`); continue; }
        const expected = h.amount * route.rate;
        const minOut = ethers.parseUnits((expected * (1 - this.p.maxSlippagePct / 100)).toFixed(out.decimals > 8 ? 8 : out.decimals), out.decimals);
        try {
          const rc = await (await this.bot.sweep(h.address, 0n, route.hops, minOut, pay.address)).wait();
          const amt = this._sweptAmount(rc, out.decimals);
          total += amt;
          parts.push(`${h.amount.toPrecision(4)} ${h.symbol}`);
        } catch (e) {
          this.bot.runner?.reset?.();
          this.store.log(`Payout swap ${h.symbol} failed: ${e.shortMessage || e.message}`);
        }
      }
      // 2) send the payout token itself
      const bal = await new ethers.Contract(out.address, ABI.erc20, this.provider).balanceOf(this.botAddr);
      if (bal > 0n) {
        try {
          const rc = await (await this.bot.sweep(out.address, 0n, [], 0n, pay.address)).wait();
          total += this._sweptAmount(rc, out.decimals);
          parts.push(`${ethers.formatUnits(bal, out.decimals)} ${out.symbol}`);
        } catch (e) {
          this.bot.runner?.reset?.();
          this.store.log(`Payout send failed: ${e.shortMessage || e.message}`);
        }
      }
    });
    if (total > 0) {
      this.store.payout({ amount: total, token: out.symbol, to: pay.address, from: parts.join(' + '), reason });
      this.store.log(`PAYOUT: ${total.toFixed(2)} ${out.symbol} → ${short(pay.address)} (${reason})`);
      this.notify.send(`💸 Payout sent: <b>${total.toFixed(2)} ${out.symbol}</b> → ${short(pay.address)}\nFrom: ${parts.join(' + ')}`);
    }
    await this.refreshHoldings();
    return { ok: true, amount: total, token: out.symbol };
  }

  _sweptAmount(rc, decimals) {
    for (const l of rc.logs) {
      try {
        const ev = ABI.flashBot.parseLog(l);
        if (ev?.name === 'Swept') return Number(ethers.formatUnits(ev.args.amountOut, decimals));
      } catch { /* not ours */ }
    }
    return 0;
  }

  dailySummary() {
    const hour = this.cfg.notifications?.dailySummaryHour;
    if (hour === undefined || hour === null) return;
    const now = new Date();
    const day = now.toDateString();
    if (now.getHours() !== hour || this.lastSummaryDay === day) return;
    this.lastSummaryDay = day;
    const s = this.store.state;
    const since = Date.now() - 24 * 3600e3;
    const t = s.trades.filter((x) => x.t >= since);
    const ok = t.filter((x) => x.action === 'traded');
    const net = ok.reduce((a, x) => a + x.netUsd, 0) - t.filter((x) => x.action === 'failed').reduce((a, x) => a + x.gasUsd, 0);
    const paid = s.payouts.filter((x) => x.t >= since).reduce((a, x) => a + x.amount, 0);
    const r = this.risk.status();
    this.notify.send([
      '📊 <b>Daily summary (24h)</b>',
      `Net profit: <b>$${net.toFixed(2)}</b>`,
      `Trades: ${ok.length} ok · ${t.length - ok.length} failed`,
      `Opportunities seen: ${s.opportunities.filter((x) => x.t >= since).length}+`,
      `Paid out: ${paid.toFixed(2)}`,
      `In contract: $${(s.status.holdingsUsd || 0).toFixed(2)}`,
      `Gas wallet: ${Number(s.status.ethBalance || 0).toFixed(5)} ETH`,
      `Breaker: ${r.breaker}${r.breakerReason ? ' (' + r.breakerReason + ')' : ''}`,
      `All-time profit: $${s.stats.profitUsd.toFixed(2)}`,
      '',
      this.niche ? this.niche.telegramTop(3) : '',
    ].join('\n'));
  }
}

module.exports = { Autopilot };
