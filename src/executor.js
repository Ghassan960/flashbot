// Decides whether an opportunity is worth it after gas, applies safety checks, and sends transactions.
const { ethers, ABI } = require('./util');

class Executor {
  constructor({ cfg, bot, provider, store, markets, trade, risk, notify }) {
    Object.assign(this, { cfg, bot, provider, store, markets, trade, risk, notify });
    this.lastTradeAt = 0;
    this.gasPrice = null;
    this._lock = Promise.resolve();
    this.locked = false;
  }

  // Only one transaction at a time (trades, payouts and gas top-ups share the wallet nonce).
  async exclusive(fn) {
    const prev = this._lock;
    let release;
    this._lock = new Promise((r) => (release = r));
    await prev;
    this.locked = true;
    try { return await fn(); } finally { this.locked = false; release(); }
  }

  async updateGasPrice() {
    const fd = await this.provider.getFeeData();
    this.gasPrice = fd.gasPrice ?? fd.maxFeePerGas;
  }

  usd(tokenAddr) {
    return this.markets.priceUsd.get(tokenAddr.toLowerCase()) || 0;
  }

  ethUsd() {
    const weth = this.cfg.baseTokens.find((t) => t.symbol === 'WETH');
    return this.usd(weth.address);
  }

  gasCostUsd(gasUnits, gasPrice = this.gasPrice) {
    return Number(ethers.formatEther(gasUnits * gasPrice)) * this.ethUsd();
  }

  /*
    o = { type:'arb'|'liq', key, fn, args (without minProfit), profitRaw, token, route, size, minNet, share }
  */
  async handle(o) {
    const { state } = this.store;
    const grossUsd = Number(ethers.formatUnits(o.profitRaw, o.token.decimals)) * this.usd(o.token.address);
    const minProfit = (o.profitRaw * BigInt(Math.round(o.share * 1000))) / 1000n;
    const args = [...o.args, minProfit];

    let gas;
    try {
      gas = await this.bot[o.fn].estimateGas(...args);
    } catch {
      return null; // gone already
    }
    if (!this.gasPrice) await this.updateGasPrice();
    const gasUsd = this.gasCostUsd(gas);
    const netUsd = grossUsd - gasUsd;
    const rec = { type: o.type, route: o.route, size: o.size, grossUsd, gasUsd, netUsd, action: 'below-threshold', tx: '' };

    if (netUsd < o.minNet) {
      rec.action = 'below-threshold';
    } else if (!this.trade || o.noTrade) {
      rec.action = o.noTrade && this.trade ? 'not-a-target' : 'alert';
      this.store.log(`OPPORTUNITY [${o.type}] ${o.route} | ${o.size} | net $${netUsd.toFixed(2)}`);
      this.notify.send(`👀 Opportunity (alert mode)\n${o.route}\n${o.size} · net <b>$${netUsd.toFixed(2)}</b>`, { throttleKey: `opp:${o.key}` });
    } else if (state.status.paused) {
      rec.action = 'paused';
    } else if (this.gasPrice > ethers.parseUnits(String(this.cfg.maxGasPriceGwei), 'gwei')) {
      rec.action = 'gas-too-high';
    } else if (this.locked || Date.now() - this.lastTradeAt < (this.cfg.cooldownMs || 0)) {
      rec.action = 'cooldown';
    } else {
      const r = this.risk.allow();
      if (!r.ok) rec.action = 'breaker';
      else await this.exclusive(() => this._send(o, args, gas, rec));
    }
    this.store.opportunity(rec);
    return rec;
  }

  async _send(o, args, gas, rec) {
    this.store.log(`TRADING [${o.type}] ${o.route} | ${o.size} | expected net $${rec.netUsd.toFixed(2)}`);
    try {
      const tx = await this.bot[o.fn](...args, { gasLimit: (gas * 130n) / 100n });
      rec.tx = tx.hash;
      const rc = await tx.wait();
      for (const l of rc.logs) {
        try {
          const ev = ABI.flashBot.parseLog(l);
          if (ev && (ev.name === 'Arbitrage' || ev.name === 'Liquidation')) {
            rec.grossUsd = Number(ethers.formatUnits(ev.args.profit, o.token.decimals)) * this.usd(o.token.address);
          }
        } catch { /* other contract's log */ }
      }
      rec.gasUsd = this.gasCostUsd(rc.gasUsed, rc.gasPrice ?? this.gasPrice);
      rec.netUsd = rec.grossUsd - rec.gasUsd;
      rec.action = 'traded';
      this.store.log(`TRADED ${tx.hash} | real net $${rec.netUsd.toFixed(2)}`);
      this.notify.send(`✅ ${o.type === 'liq' ? 'Liquidation' : 'Arbitrage'} profit <b>$${rec.netUsd.toFixed(2)}</b>\n${o.route}\n${o.size}\n${this.cfg.explorer}/tx/${tx.hash}`);
    } catch (e) {
      rec.action = 'failed';
      const used = e.receipt?.gasUsed;
      rec.gasUsd = used ? this.gasCostUsd(used) : 0;
      rec.netUsd = -rec.gasUsd;
      this.bot.runner?.reset?.(); // re-sync nonce after any failure
      this.store.log(`FAILED: ${e.shortMessage || e.message}`);
      this.notify.send(`⚠️ Trade failed (lost $${rec.gasUsd.toFixed(2)} gas)\n${o.route}\n${e.shortMessage || e.message}`, { throttleKey: 'fail', throttleMs: 60e3 });
    }
    this.risk.record(o.key, rec.action === 'traded');
    this.lastTradeAt = Date.now();
    this.store.trade({ ...rec });
  }
}

module.exports = { Executor };
