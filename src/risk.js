// Circuit breaker + route blacklist: stops the bot from burning gas when something is wrong.
class Risk {
  constructor(cfg, store, notify) {
    this.c = {
      maxConsecutiveFailures: 3,
      pauseMinutes: 30,
      routeFailLimit: 2,
      blacklistMinutes: 120,
      maxDailyFailedGasUsd: 5,
      maxDailyLossUsd: 10,
      ...(cfg.risk || {}),
    };
    Object.assign(this, { store, notify });
    this.consecutive = 0;
    this.pausedUntil = 0;
    this.pauseReason = '';
    this.fails = new Map(); // routeKey -> count
    this.blacklist = new Map(); // routeKey -> until
  }

  _last24h() {
    const since = Date.now() - 24 * 3600e3;
    const recent = this.store.state.trades.filter((t) => t.t >= since);
    const failedGas = recent.filter((t) => t.action === 'failed').reduce((a, t) => a + (t.gasUsd || 0), 0);
    const net = recent.reduce((a, t) => a + (t.action === 'traded' ? t.netUsd : -(t.gasUsd || 0)), 0);
    return { failedGas, net };
  }

  _pause(minutes, reason) {
    this.pausedUntil = Date.now() + minutes * 60e3;
    this.pauseReason = reason;
    this.store.log(`CIRCUIT BREAKER: ${reason}. Trading paused for ${minutes} min.`);
    this.notify.send(`🛑 Circuit breaker: ${reason}\nTrading paused for ${minutes} min.`);
  }

  allow() {
    if (Date.now() < this.pausedUntil) return { ok: false, reason: this.pauseReason };
    const d = this._last24h();
    if (d.failedGas >= this.c.maxDailyFailedGasUsd) {
      this._pause(60, `failed-trade gas $${d.failedGas.toFixed(2)} in 24h (limit $${this.c.maxDailyFailedGasUsd})`);
      return { ok: false, reason: this.pauseReason };
    }
    if (d.net <= -this.c.maxDailyLossUsd) {
      this._pause(60, `net loss $${(-d.net).toFixed(2)} in 24h (limit $${this.c.maxDailyLossUsd})`);
      return { ok: false, reason: this.pauseReason };
    }
    return { ok: true };
  }

  isBlacklisted(key) {
    const until = this.blacklist.get(key);
    if (!until) return false;
    if (Date.now() > until) { this.blacklist.delete(key); this.fails.delete(key); return false; }
    return true;
  }

  record(key, ok) {
    if (ok) { this.consecutive = 0; this.fails.delete(key); return; }
    this.consecutive++;
    const n = (this.fails.get(key) || 0) + 1;
    this.fails.set(key, n);
    if (n >= this.c.routeFailLimit) {
      this.blacklist.set(key, Date.now() + this.c.blacklistMinutes * 60e3);
      this.store.log(`Route blacklisted for ${this.c.blacklistMinutes} min after ${n} failures`);
    }
    if (this.consecutive >= this.c.maxConsecutiveFailures) {
      this._pause(this.c.pauseMinutes, `${this.consecutive} failed trades in a row`);
      this.consecutive = 0;
    }
  }

  status() {
    const d = this._last24h();
    const paused = Date.now() < this.pausedUntil;
    return {
      breaker: paused ? 'paused' : 'ok',
      breakerReason: paused ? this.pauseReason : '',
      resumesAt: paused ? this.pausedUntil : null,
      consecutiveFails: this.consecutive,
      blacklisted: [...this.blacklist.values()].filter((u) => u > Date.now()).length,
      failedGas24h: d.failedGas,
      net24h: d.net,
    };
  }
}

module.exports = { Risk };
