// Shared in-memory state for the bot and the dashboard, with trade history saved to disk.
const fs = require('fs');
const path = require('path');

const MAX = { opportunities: 100, trades: 500, logs: 200, series: 2000, latency: 300 };

function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const histFile = path.join(dataDir, 'history.json');
  const csvFile = path.join(dataDir, 'opportunities.csv');
  if (!fs.existsSync(csvFile)) {
    fs.writeFileSync(csvFile, 'time,type,mode,route,size,grossUsd,gasUsd,netUsd,action,tx\n');
  }

  let saved = { trades: [], profitSeries: [], payouts: [], gasTopups: [], totals: { profitUsd: 0, gasUsd: 0, trades: 0, failed: 0, paidOut: 0 } };
  try { saved = { ...saved, ...JSON.parse(fs.readFileSync(histFile, 'utf8')) }; } catch { /* first run */ }

  const s = {
    status: {
      mode: 'alert', paused: false, chainId: null, block: null, wallet: null, ethBalance: null,
      contract: null, startedAt: Date.now(), lastScanAt: null, lastScanMs: null,
      pools: 0, tokens: 0, users: 0, rpc: 'http',
    },
    stats: {
      scans: 0, candidates: 0, opportunities: 0, liqChecks: 0, liquidatable: 0,
      ...saved.totals,
    },
    profitSeries: saved.profitSeries, // [{t, cum}]
    latency: [], // [{t, ms}]
    spreads: [], // current best routes
    opportunities: [],
    trades: saved.trades,
    payouts: saved.payouts || [],
    gasTopups: saved.gasTopups || [],
    holdings: [],
    watchlist: [],
    logs: [],
  };

  function persist() {
    fs.writeFileSync(histFile, JSON.stringify({
      trades: s.trades.slice(-MAX.trades),
      profitSeries: s.profitSeries.slice(-MAX.series),
      payouts: s.payouts.slice(0, 200),
      gasTopups: s.gasTopups.slice(0, 200),
      totals: { profitUsd: s.stats.profitUsd, gasUsd: s.stats.gasUsd, trades: s.stats.trades, failed: s.stats.failed, paidOut: s.stats.paidOut || 0 },
    }));
  }

  const push = (arr, item, max) => { arr.unshift(item); if (arr.length > max) arr.length = max; };

  return {
    state: s,
    log(msg) {
      const line = `[${new Date().toLocaleString('sv-SE')}] ${msg}`;
      console.log(line);
      push(s.logs, line, MAX.logs);
    },
    latency(ms) {
      s.latency.push({ t: Date.now(), ms });
      if (s.latency.length > MAX.latency) s.latency.shift();
    },
    opportunity(o) {
      s.stats.opportunities++;
      push(s.opportunities, { t: Date.now(), ...o }, MAX.opportunities);
      fs.appendFileSync(csvFile, [new Date().toISOString(), o.type, s.status.mode, `"${o.route}"`, o.size,
        o.grossUsd.toFixed(4), o.gasUsd.toFixed(4), o.netUsd.toFixed(4), o.action, o.tx || ''].join(',') + '\n');
    },
    payout(p) {
      push(s.payouts, { t: Date.now(), ...p }, 200);
      s.stats.paidOut = (s.stats.paidOut || 0) + p.amount;
      persist();
    },
    gasTopup(g) {
      push(s.gasTopups, { t: Date.now(), ...g }, 200);
      persist();
    },
    // Net profit per day for the last `days` days (failed trades count their gas as a loss)
    daily(days = 14) {
      const out = [];
      const today = new Date(); today.setHours(0, 0, 0, 0);
      for (let i = days - 1; i >= 0; i--) {
        const start = today.getTime() - i * 86400e3;
        const end = start + 86400e3;
        const net = s.trades.filter((t) => t.t >= start && t.t < end)
          .reduce((a, t) => a + (t.action === 'traded' ? t.netUsd : -(t.gasUsd || 0)), 0);
        out.push({ day: start, net });
      }
      return out;
    },
    trade(t) {
      const ok = t.action === 'traded';
      if (ok) { s.stats.trades++; s.stats.profitUsd += t.netUsd; } else s.stats.failed++;
      s.stats.gasUsd += t.gasUsd;
      push(s.trades, { t: Date.now(), ...t }, MAX.trades);
      s.profitSeries.push({ t: Date.now(), cum: Number(s.stats.profitUsd.toFixed(4)) });
      if (s.profitSeries.length > MAX.series) s.profitSeries.shift();
      persist();
    },
  };
}

module.exports = { createStore };
