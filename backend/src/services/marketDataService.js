// backend/src/services/marketDataService.js
const { supabase } = require('../config/supabase');
const kiteService = require('./kiteService');

class MarketDataService {
  constructor() {
    this.cache = new Map();
    this.cacheTimeout = 5000; // 5s cache (was 1.5s — reduces DB hits)
  }

  async getQuote(symbol) {
    const sym = String(symbol || '').toUpperCase();
    const cacheKey = `quote_${sym}`;
    const cached = this.cache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.data;
    }

    const { data, error } = await supabase
      .from('symbols')
      .select('*')
      .eq('symbol', sym)
      .single();

    if (error || !data) return null;

    const quote = {
      symbol: data.symbol,
      displayName: data.display_name,
      exchange: data.exchange,
      category: data.category,
      lastPrice: Number(data.last_price || 0),
      bid: Number(data.bid || 0),
      ask: Number(data.ask || 0),
      open: Number(data.open_price ?? data.open ?? 0),
      high: Number(data.high_price ?? data.high ?? 0),
      low: Number(data.low_price ?? data.low ?? 0),
      close: Number(data.close ?? 0),
      previousClose: Number(data.previous_close ?? 0),
      change: Number(data.change_value || 0),
      changePercent: Number(data.change_percent || 0),
      volume: Number(data.volume || 0),
      lotSize: Number(data.lot_size || 1),
      tickSize: Number(data.tick_size || 0.05),
      tradingHours: data.trading_hours || null,
      timestamp: Date.now(),
      source: data.kite_instrument_token ? 'kite' : 'db',
    };

    this.cache.set(cacheKey, { data: quote, timestamp: Date.now() });
    return quote;
  }

  async getQuotes(symbols) {
    const out = {};
    for (const s of symbols || []) {
      const q = await this.getQuote(s);
      if (q) out[String(s).toUpperCase()] = q;
    }
    return out;
  }

  // Candles: Kite only, NO simulation fallback
  async getCandles(symbol, timeframe = '1h', count = 100) {
    const sym = String(symbol || '').toUpperCase();
    try {
      const candles = await kiteService.getHistoricalCandles(sym, timeframe, Number(count) || 100);
      if (candles && candles.length) return candles;
    } catch (e) {
      console.error('getCandles error:', e.message);
    }
    return []; // Empty — no fake data
  }

  // Called by kiteStreamService when new tick arrives
  invalidateCache(symbol) {
    if (symbol) {
      this.cache.delete(`quote_${String(symbol).toUpperCase()}`);
    }
  }

  clearCache() {
    this.cache.clear();
  }
}

module.exports = new MarketDataService();