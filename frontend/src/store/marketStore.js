// frontend/src/store/marketStore.js
import { create } from 'zustand';
import api from '../services/api';

/* ── Price-update batching (prevents 500 re-renders/sec) ── */
let _pendingBatch = {};
let _batchTimer = null;
const BATCH_MS = 300; // Collect updates for 300ms then flush once

function _scheduleBatchFlush(set, get) {
  if (_batchTimer) return; // already scheduled

  _batchTimer = setTimeout(() => {
    const updates = { ..._pendingBatch };
    _pendingBatch = {};
    _batchTimer = null;

    const keys = Object.keys(updates);
    if (keys.length === 0) return;

    set((state) => {
      const newQuotes = { ...state.quotes };

      for (const sym of keys) {
        const item = updates[sym];
        const existing = newQuotes[sym] || {};

        newQuotes[sym] = {
          ...existing,
          symbol: sym,
          bid: Number(item.bid ?? existing.bid ?? 0),
          ask: Number(item.ask ?? existing.ask ?? 0),
          last: Number(item.last ?? item.last_price ?? existing.last ?? 0),
          open: Number(item.open ?? existing.open ?? 0),
          high: Number(item.high ?? existing.high ?? 0),
          low: Number(item.low ?? existing.low ?? 0),
          change: Number(item.change ?? item.change_value ?? existing.change ?? 0),
          change_percent: Number(
            item.changePercent ?? item.change_percent ?? existing.change_percent ?? 0
          ),
          volume: Number(item.volume ?? existing.volume ?? 0),
          timestamp: item.timestamp || Date.now(),
          source: item.source || 'socket',
        };
      }

      return { quotes: newQuotes };
    });
  }, BATCH_MS);
}

const useMarketStore = create((set, get) => ({
  symbols: [],
  quotes: {},
  loading: false,
  error: null,
  initialized: false,

  fetchSymbols: async () => {
    const state = get();
    if (state.loading || state.initialized) return state.symbols;

    try {
      set({ loading: true });
      const res = await api.get('/market/symbols', { params: { limit: 5000 } });

      if (res.data.success) {
        const symbols = res.data.symbols || [];

        const quotes = {};
        symbols.forEach((s) => {
          quotes[s.symbol] = {
            symbol: s.symbol,
            bid: Number(s.bid || s.last_price || 0),
            ask: Number(s.ask || s.last_price || 0),
            last: Number(s.last_price || 0),
            open: Number(s.open_price || s.open || 0),
            high: Number(s.high_price || s.high || 0),
            low: Number(s.low_price || s.low || 0),
            change: Number(s.change_value || 0),
            change_percent: Number(s.change_percent || 0),
            volume: Number(s.volume || 0),
            display_name: s.display_name,
            category: s.category,
            exchange: s.exchange,
            lot_size: s.lot_size,
            tick_size: s.tick_size,
            underlying: s.underlying,
            expiry_date: s.expiry_date,
            source: s.last_update ? 'db' : 'init',
          };
        });

        set({ symbols, quotes, loading: false, error: null, initialized: true });
        return symbols;
      }

      set({ loading: false, initialized: true });
      return [];
    } catch (error) {
      console.error('fetchSymbols error:', error);
      set({ loading: false, error: error.message, initialized: true });
      return [];
    }
  },

  refreshSymbols: async () => {
    set({ initialized: false, loading: false });
    return get().fetchSymbols();
  },

  /* ✅ Batched price update — all incoming ticks are collected for 300ms
       then applied as ONE state update → ONE re-render cycle */
  updatePrice: (data) => {
    if (!data) return;

    if (Array.isArray(data)) {
      data.forEach((item) => {
        if (item?.symbol) {
          _pendingBatch[String(item.symbol).toUpperCase()] = item;
        }
      });
    } else if (typeof data === 'object' && data.symbol) {
      _pendingBatch[String(data.symbol).toUpperCase()] = data;
    }

    _scheduleBatchFlush(set, get);
  },

  getQuote: async (symbol) => {
    if (!symbol) return null;
    const sym = String(symbol).toUpperCase();
    const existing = get().quotes[sym];

    // Use cached if fresh (< 5s)
    if (existing?.timestamp && Date.now() - existing.timestamp < 5000) {
      return existing;
    }

    try {
      const res = await api.get(`/market/quote/${sym}`);
      if (res.data.success && res.data.quote) {
        const q = res.data.quote;
        const quote = {
          symbol: sym,
          bid: Number(q.bid || q.last_price || 0),
          ask: Number(q.ask || q.last_price || 0),
          last: Number(q.last_price || q.lastPrice || 0),
          open: Number(q.open_price || q.open || 0),
          high: Number(q.high_price || q.high || 0),
          low: Number(q.low_price || q.low || 0),
          change: Number(q.change_value || q.change || 0),
          change_percent: Number(q.change_percent || q.changePercent || 0),
          volume: Number(q.volume || 0),
          display_name: q.display_name || q.displayName,
          timestamp: Date.now(),
          source: q.source || 'api',
        };

        set((state) => ({ quotes: { ...state.quotes, [sym]: quote } }));
        return quote;
      }
    } catch (error) {
      // Silently fail, use cached
    }

    return existing || null;
  },

  getLocalQuote: (symbol) => {
    if (!symbol) return null;
    return get().quotes[String(symbol).toUpperCase()] || null;
  },
}));

export default useMarketStore;