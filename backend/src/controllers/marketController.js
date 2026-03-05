// backend/src/controllers/marketController.js
const { supabase } = require('../config/supabase');
const kiteService = require('../services/kiteService');

const ALLOWED_CATEGORIES = [
  'index_futures',
  'stock_futures',
  'sensex_futures',
  'commodity_futures',
];

/**
 * Get all symbols (futures only)
 * Only shows aliases (RELIANCE-I, NIFTY-I etc), hides raw contracts (RELIANCE26MARFUT)
 */
exports.getSymbols = async (req, res) => {
  try {
    const { category, search, limit = 5000, showAll } = req.query;

    let allSymbols = [];
    const batchSize = 1000;
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      let query = supabase
        .from('symbols')
        .select('*')
        .eq('is_active', true)
        .eq('instrument_type', 'FUT')
        .in('category', ALLOWED_CATEGORIES);

      // ✅ Only show aliases (series I, II, III) by default
      // Raw contract names hidden from user — they exist for Kite token mapping only
      if (showAll !== 'true') {
        query = query.not('series', 'is', null);
      }

      // Category filter
      if (category && category !== 'all' && ALLOWED_CATEGORIES.includes(category)) {
        query = query.eq('category', category);
      }

      // Search filter
      if (search && search.trim()) {
        const term = search.trim();
        query = query.or(
          `symbol.ilike.%${term}%,display_name.ilike.%${term}%,underlying.ilike.%${term}%`
        );
      }

      query = query
        .order('underlying', { ascending: true })
        .order('series', { ascending: true })
        .range(offset, offset + batchSize - 1);

      const { data: batch, error } = await query;
      if (error) throw error;

      if (batch && batch.length > 0) {
        allSymbols = allSymbols.concat(batch);
        offset += batchSize;
        if (batch.length < batchSize || allSymbols.length >= parseInt(limit)) hasMore = false;
      } else {
        hasMore = false;
      }

      if (offset >= 10000) hasMore = false;
    }

    if (allSymbols.length > parseInt(limit)) {
      allSymbols = allSymbols.slice(0, parseInt(limit));
    }

    // ✅ Check if stream is running
    const kiteStreamService = require('../services/kiteStreamService');
    const streamStatus = kiteStreamService.status();

    if (allSymbols.length === 0) {
      return res.json({
        success: true,
        symbols: [],
        source: 'zerodha',
        total: 0,
        streamRunning: streamStatus.running,
        message: 'No symbols found. Please sync symbols from Kite Connect (Admin → Sync Symbols).',
      });
    }

    res.json({
      success: true,
      symbols: allSymbols,
      source: 'zerodha',
      total: allSymbols.length,
      streamRunning: streamStatus.running,
      lastTickAt: streamStatus.lastTickAt,
    });
  } catch (error) {
    console.error('getSymbols error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch symbols: ' + error.message });
  }
};

/**
 * Get quote — DB only
 */
exports.getQuote = async (req, res) => {
  try {
    const { symbol } = req.params;
    if (!symbol) return res.status(400).json({ success: false, message: 'Symbol required' });

    const { data: sym, error } = await supabase
      .from('symbols')
      .select('*')
      .eq('symbol', symbol.toUpperCase())
      .single();

    if (error || !sym) {
      return res.status(404).json({ success: false, message: 'Symbol not found. Please sync symbols from Kite.' });
    }

    // ✅ Add staleness warning
    const lastUpdate = new Date(sym.last_update);
    const minutesOld = (Date.now() - lastUpdate.getTime()) / 60000;
    const isStale = minutesOld > 5;

    res.json({
      success: true,
      quote: sym,
      source: 'database',
      isStale,
      minutesOld: Math.round(minutesOld),
      warning: isStale ? 'Price data may be outdated. Check if Kite stream is running.' : null,
    });
  } catch (error) {
    console.error('getQuote error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get candles — Kite only
 */
exports.getCandles = async (req, res) => {
  try {
    const { symbol } = req.params;
    const { timeframe = '15m', count = 300 } = req.query;

    const candles = await kiteService.getHistoricalCandles(symbol, timeframe, parseInt(count));

    if (candles && candles.length > 0) {
      return res.json({ success: true, candles, source: 'kite' });
    }

    res.json({
      success: true,
      candles: [],
      source: 'none',
      message: 'Historical data unavailable. Kite session may have expired.',
    });
  } catch (error) {
    console.error('getCandles error:', error);
    res.json({ success: true, candles: [], source: 'none', message: error.message });
  }
};

/**
 * Search symbols — only aliases
 */
exports.searchSymbols = async (req, res) => {
  try {
    const { q, limit = 100 } = req.query;
    if (!q || q.trim().length < 1) {
      return res.json({ success: true, symbols: [], source: 'zerodha' });
    }

    const term = q.trim();
    const { data: symbols, error } = await supabase
      .from('symbols')
      .select('*')
      .eq('is_active', true)
      .eq('instrument_type', 'FUT')
      .in('category', ALLOWED_CATEGORIES)
      .not('series', 'is', null)  // ✅ Only aliases
      .or(`symbol.ilike.%${term}%,display_name.ilike.%${term}%,underlying.ilike.%${term}%`)
      .order('underlying', { ascending: true })
      .order('series', { ascending: true })
      .limit(parseInt(limit));

    if (error) throw error;

    res.json({ success: true, symbols: symbols || [], source: 'zerodha', total: symbols?.length || 0 });
  } catch (error) {
    console.error('searchSymbols error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};