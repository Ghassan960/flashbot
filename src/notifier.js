// Telegram alerts. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env to enable.
class Notifier {
  constructor(name, store) {
    this.name = name;
    this.store = store;
    this.token = process.env.TELEGRAM_BOT_TOKEN || '';
    this.chat = process.env.TELEGRAM_CHAT_ID || '';
    this.base = process.env.TELEGRAM_API || 'https://api.telegram.org';
    this.enabled = !!(this.token && this.chat);
    this.queue = [];
    this.running = false;
    this.lastByKey = new Map();
    this.sent = 0;
  }

  // throttleKey: suppress repeats of the same alert within throttleMs
  send(text, { throttleKey, throttleMs = 10 * 60e3 } = {}) {
    if (!this.enabled) return;
    if (throttleKey) {
      const last = this.lastByKey.get(throttleKey) || 0;
      if (Date.now() - last < throttleMs) return;
      this.lastByKey.set(throttleKey, Date.now());
    }
    this.queue.push(`<b>${this.name}</b>\n${text}`);
    this._pump();
  }

  async _pump() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) {
      const text = this.queue.shift();
      try {
        const r = await fetch(`${this.base}/bot${this.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: this.chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
        });
        if (!r.ok) this.store.log(`Telegram error ${r.status}`);
        else this.sent++;
      } catch (e) {
        this.store.log(`Telegram unreachable: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, 1100)); // Telegram rate limit
    }
    this.running = false;
  }
}

module.exports = { Notifier };
