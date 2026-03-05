// backend/src/services/kiteStreamService.js
const { KiteTicker } = require('kiteconnect');
const { supabase } = require('../config/supabase');
const kiteService = require('./kiteService');
const marketDataService = require('./marketDataService');

class KiteStreamService {
  constructor() {
    this.ticker = null;
    this.io = null;
    this.running = false;
    this.tokenToSymbols = new Map();
    this.lastTickAt = null;

    // Auto-reconnect
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 100;
    this.reconnectTimer = null;
    this.subscribedTokens = [];

    // Batch DB writes — collect ticks, flush once per second
    this.pendingUpdates = new Map();
    this.flushInterval = null;
    this.FLUSH_MS = 1000;
  }

  isRunning() {
    return this.running;
  }

  async buildTokenMap() {
    const { data, error } = await supabase
      .from('symbols')
      .select('symbol, kite_instrument_token')
      .eq('is_active', true)
      .not('kite_instrument_token', 'is', null);

    if (error) throw error;

    const map = new Map();
    for (const row of data || []) {
      const token = Number(row.kite_instrument_token);
      if (!map.has(token)) map.set(token, []);
      map.get(token).push(row.symbol);
    }

    this.tokenToSymbols = map;
    return map;
  }

  async start(io) {
    this.io = io;

    await kiteService.init();
    if (!kiteService.isSessionReady()) {
      console.log('ℹ️  Kite session not ready. Stream not started.');
      return { started: false, reason: 'kite session not ready' };
    }

    await this.buildTokenMap();
    const tokens = Array.from(this.tokenToSymbols.keys());

    if (tokens.length === 0) {
      console.log('ℹ️  No kite instrument tokens found in symbols table.');
      return { started: false, reason: 'no tokens' };
    }

    this.subscribedTokens = tokens;
    this._connectTicker(tokens);

    // Start batch-flush interval
    if (this.flushInterval) clearInterval(this.flushInterval);
    this.flushInterval = setInterval(() => this._flushToDB(), this.FLUSH_MS);

    return { started: true, tokens: tokens.length };
  }

  /* ────────── internal: connect / reconnect ────────── */

  _connectTicker(tokens) {
    const apiKey = process.env.KITE_API_KEY;
    const accessToken = kiteService.accessToken;

    // Clean up old ticker
    if (this.ticker) {
      try { this.ticker.disconnect(); } catch (_) {}
      this.ticker = null;
    }

    this.ticker = new KiteTicker({ api_key: apiKey, access_token: accessToken });

    this.ticker.on('connect', () => {
      console.log(`✅ KiteTicker connected — subscribing ${tokens.length} tokens`);
      this.running = true;
      this.reconnectAttempts = 0;
      this.ticker.subscribe(tokens);
      this.ticker.setMode('full', tokens);
    });

    this.ticker.on('ticks', (ticks) => {
      this.lastTickAt = new Date().toISOString();
      this._processTicks(ticks);
    });

    this.ticker.on('error', (err) => {
      console.error('❌ KiteTicker error:', err?.message || err);
    });

    this.ticker.on('close', () => {
      console.log('❌ KiteTicker closed');
      this.running = false;
      this._scheduleReconnect();
    });

    this.ticker.on('reconnect', (attempt, delay) => {
      console.log(`🔄 KiteTicker built-in reconnect #${attempt}, delay ${delay}ms`);
    });

    this.ticker.connect();
  }

  _scheduleReconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.error('❌ KiteTicker: max reconnect attempts reached. Giving up.');
      return;
    }

    // Exponential back-off capped at 30 s
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    this.reconnectAttempts++;
    console.log(`🔄 Scheduling KiteTicker reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`);

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);

    this.reconnectTimer = setTimeout(async () => {
      try {
        // Token may have been refreshed while we were waiting
        const freshToken = await kiteService.getAccessTokenFromDB();
        if (freshToken && freshToken !== kiteService.accessToken) {
          kiteService.accessToken = freshToken;
          kiteService.kc.setAccessToken(freshToken);
          console.log('🔑 Loaded refreshed Kite access token for reconnect');
        }

        if (kiteService.isSessionReady()) {
          this._connectTicker(this.subscribedTokens);
        } else {
          console.log('ℹ️  Kite session expired. Cannot reconnect.');
          this._scheduleReconnect();
        }
      } catch (e) {
        console.error('Reconnect error:', e.message);
        this._scheduleReconnect();
      }
    }, delay);
  }

  /* ────────── tick processing ────────── */

  _processTicks(ticks) {
    if (!ticks || ticks.length === 0) return;

    for (const t of ticks) {
      const token = Number(t.instrument_token);
      const symbols = this.tokenToSymbols.get(token);
      if (!symbols || symbols.length === 0) continue;

      const last = Number(t.last_price || 0);
      if (last <= 0) continue; // skip garbage ticks

      const ohlc = t.ohlc || {};
      const prevClose = Number(ohlc.close || 0);
      const chgVal = prevClose ? last - prevClose : 0;
      const chgPct = prevClose ? (chgVal / prevClose) * 100 : 0;

      let bid = last, ask = last;
      if (t.depth?.buy?.length && t.depth.buy[0].price > 0)  bid = Number(t.depth.buy[0].price);
      if (t.depth?.sell?.length && t.depth.sell[0].price > 0) ask = Number(t.depth.sell[0].price);

      const volume = Number(t.volume_traded || t.volume || 0);

      const dbPayload = {
        last_price: last,
        bid,
        ask,
        open_price: Number(ohlc.open || last),
        high_price: Number(ohlc.high || last),
        low_price: Number(ohlc.low || last),
        previous_close: prevClose || last,
        change_value: parseFloat(chgVal.toFixed(2)),
        change_percent: parseFloat(chgPct.toFixed(2)),
        volume,
        last_update: new Date().toISOString(),
      };

      // Buffer for batch DB write
      for (const s of symbols) {
        this.pendingUpdates.set(s, dbPayload);
        marketDataService.invalidateCache(s);
      }

      // Emit to sockets IMMEDIATELY (no DB round-trip)
      const socketPayload = {
        bid,
        ask,
        last,
        open: dbPayload.open_price,
        high: dbPayload.high_price,
        low: dbPayload.low_price,
        change: dbPayload.change_value,
        changePercent: dbPayload.change_percent,
        volume,
        timestamp: Date.now(),
        source: 'kite',
      };

      for (const s of symbols) {
        this.io?.to(`symbol:${s}`).emit('price:update', { symbol: s, ...socketPayload });
      }
    }
  }

  /* ────────── batch flush to Supabase ────────── */

  async _flushToDB() {
    if (this.pendingUpdates.size === 0) return;

    // Snapshot & clear
    const snapshot = new Map(this.pendingUpdates);
    this.pendingUpdates.clear();

    // Group symbols that share the SAME payload (same instrument token → same data)
    const payloadGroups = new Map();
    for (const [symbol, payload] of snapshot) {
      const key = `${payload.last_price}_${payload.bid}_${payload.ask}`;
      if (!payloadGroups.has(key)) payloadGroups.set(key, { payload, symbols: [] });
      payloadGroups.get(key).symbols.push(symbol);
    }

    // One UPDATE per group (aliases share same token → same key → one query)
    const promises = [];
    for (const { payload, symbols } of payloadGroups.values()) {
      promises.push(
        supabase
          .from('symbols')
          .update(payload)
          .in('symbol', symbols)
          .then(({ error }) => {
            if (error) console.error('Batch price update error:', error.message);
          })
      );
    }

    await Promise.allSettled(promises);
  }

  /* ────────── stop ────────── */

  async stop() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.flushInterval)  { clearInterval(this.flushInterval);  this.flushInterval = null; }

    try {
      if (this.ticker) { this.ticker.disconnect(); this.ticker = null; }
    } finally {
      this.running = false;
    }

    // Final flush
    await this._flushToDB();
    return { stopped: true };
  }

  status() {
    return {
      running: this.running,
      lastTickAt: this.lastTickAt,
      tokenCount: this.tokenToSymbols?.size || 0,
      pendingDbWrites: this.pendingUpdates?.size || 0,
      reconnectAttempts: this.reconnectAttempts,
    };
  }
}

module.exports = new KiteStreamService();