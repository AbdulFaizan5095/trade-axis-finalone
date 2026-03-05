// backend/src/websocket/socketHandler.js
const jwt = require('jsonwebtoken');
const { supabase } = require('../config/supabase');
const marketDataService = require('../services/marketDataService');

class SocketHandler {
  constructor(io) {
    this.io = io;
    this.connectedUsers = new Map();
    this.userSubscriptions = new Map();
    this.pnlUpdateInterval = null;
    this.slTpCheckInterval = null;

    this.initialize();
  }

  initialize() {
    // Auth middleware
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token || socket.handshake.query.token;
        if (!token) return next(new Error('Authentication required'));

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const { data: user, error } = await supabase
          .from('users')
          .select('id, email, first_name, last_name, role')
          .eq('id', decoded.id)
          .single();

        if (error || !user) return next(new Error('User not found'));

        socket.userId = user.id;
        socket.user = user;
        next();
      } catch (error) {
        next(new Error('Invalid token'));
      }
    });

    this.io.on('connection', (socket) => this.handleConnection(socket));

    // ✅ NO startPriceUpdates — simulation completely removed
    // Prices come ONLY from Kite stream via kiteStreamService
    this.startPnLUpdates();
    this.startSLTPCheck();
  }

  handleConnection(socket) {
    console.log(`✅ WS connected: ${socket.user.email}`);

    this.connectedUsers.set(socket.userId, socket);
    socket.join(`user:${socket.userId}`);

    socket.emit('connected', {
      message: 'Connected to Trade Axis',
      user: socket.user,
      timestamp: new Date().toISOString(),
    });

    socket.on('subscribe:symbols', (symbols) => this.handleSubscribeSymbols(socket, symbols));
    socket.on('unsubscribe:symbols', (symbols) => this.handleUnsubscribeSymbols(socket, symbols));
    socket.on('subscribe:account', (accountId) => this.handleSubscribeAccount(socket, accountId));
    socket.on('get:quote', (symbol) => this.handleGetQuote(socket, symbol));
    socket.on('ping', () => socket.emit('pong', { timestamp: Date.now() }));
    socket.on('disconnect', () => this.handleDisconnect(socket));

    this.sendInitialData(socket);
  }

  async sendInitialData(socket) {
    try {
      const [{ data: accounts }, { data: trades }] = await Promise.all([
        supabase.from('accounts').select('*').eq('user_id', socket.userId).eq('is_active', true),
        supabase.from('trades').select('*').eq('user_id', socket.userId).eq('status', 'open'),
      ]);

      socket.emit('accounts:update', accounts || []);
      socket.emit('trades:update', trades || []);
    } catch (error) {
      console.error('Error sending initial data:', error.message);
    }
  }

  handleSubscribeSymbols(socket, symbols) {
    if (!Array.isArray(symbols)) symbols = [symbols];
    const userSubs = this.userSubscriptions.get(socket.userId) || new Set();

    symbols.forEach((s) => {
      const sym = String(s).toUpperCase();
      userSubs.add(sym);
      socket.join(`symbol:${sym}`);
    });

    this.userSubscriptions.set(socket.userId, userSubs);
    socket.emit('subscribed', { symbols: Array.from(userSubs) });
  }

  handleUnsubscribeSymbols(socket, symbols) {
    if (!Array.isArray(symbols)) symbols = [symbols];
    const userSubs = this.userSubscriptions.get(socket.userId);
    if (userSubs) {
      symbols.forEach((s) => {
        const sym = String(s).toUpperCase();
        userSubs.delete(sym);
        socket.leave(`symbol:${sym}`);
      });
    }
    socket.emit('unsubscribed', { symbols });
  }

  handleSubscribeAccount(socket, accountId) {
    socket.join(`account:${accountId}`);
    socket.emit('account:subscribed', { accountId });
  }

  async handleGetQuote(socket, symbol) {
    try {
      const quote = await marketDataService.getQuote(symbol);
      socket.emit('quote', quote);
    } catch (error) {
      socket.emit('error', { message: error.message });
    }
  }

  handleDisconnect(socket) {
    console.log(`❌ WS disconnected: ${socket.user.email}`);
    this.connectedUsers.delete(socket.userId);
    this.userSubscriptions.delete(socket.userId);
  }

  /* ────────── Optimised P&L (batch DB reads) ────────── */
  startPnLUpdates() {
    this.pnlUpdateInterval = setInterval(async () => {
      try {
        // 1. One query: all open trades
        const { data: openTrades, error: tradesErr } = await supabase
          .from('trades')
          .select('*, accounts!inner(user_id, balance, margin)')
          .eq('status', 'open');

        if (tradesErr || !openTrades || openTrades.length === 0) return;

        // 2. One query: all prices we need
        const uniqueSymbols = [...new Set(openTrades.map((t) => t.symbol))];
        const { data: symbolPrices } = await supabase
          .from('symbols')
          .select('symbol, bid, ask, lot_size')
          .in('symbol', uniqueSymbols);

        if (!symbolPrices) return;

        const priceMap = {};
        symbolPrices.forEach((s) => { priceMap[s.symbol] = s; });

        // 3. Calculate all P&Ls in memory
        const tradeDbUpdates = [];
        const tradesByUser = {};

        for (const trade of openTrades) {
          const sp = priceMap[trade.symbol];
          if (!sp) continue;

          const currentPrice =
            trade.trade_type === 'buy'
              ? parseFloat(sp.bid || sp.ask || 0)
              : parseFloat(sp.ask || sp.bid || 0);

          if (!currentPrice || currentPrice <= 0) continue;

          const direction = trade.trade_type === 'buy' ? 1 : -1;
          const openPrice = parseFloat(trade.open_price || 0);
          const quantity = parseFloat(trade.quantity || 0);
          const lotSize = parseFloat(sp.lot_size || 1);
          const brokerage = parseFloat(trade.brokerage || 0);

          const grossPnL = (currentPrice - openPrice) * direction * quantity * lotSize;
          const netPnL = grossPnL - brokerage;

          tradeDbUpdates.push({ id: trade.id, current_price: currentPrice, profit: netPnL });

          const userId = trade.accounts.user_id;
          if (!tradesByUser[userId]) tradesByUser[userId] = [];
          tradesByUser[userId].push({
            id: trade.id,
            account_id: trade.account_id,
            symbol: trade.symbol,
            trade_type: trade.trade_type,
            open_price: openPrice,
            quantity,
            margin: parseFloat(trade.margin || 0),
            currentPrice,
            profit: netPnL,
          });
        }

        // 4. Batch update trades (parallel)
        await Promise.allSettled(
          tradeDbUpdates.map((u) =>
            supabase.from('trades').update({ current_price: u.current_price, profit: u.profit }).eq('id', u.id)
          )
        );

        // 5. Emit to users + update accounts
        for (const [userId, trades] of Object.entries(tradesByUser)) {
          // Batch PnL event
          this.io.to(`user:${userId}`).emit('trades:pnl:batch', {
            trades: trades.map((t) => ({
              tradeId: t.id,
              symbol: t.symbol,
              tradeType: t.trade_type,
              openPrice: t.open_price,
              currentPrice: t.currentPrice,
              quantity: t.quantity,
              profit: t.profit,
              timestamp: Date.now(),
            })),
            timestamp: Date.now(),
          });

          // Per-trade events (some components may listen to these)
          for (const t of trades) {
            this.io.to(`user:${userId}`).emit('trade:pnl', {
              tradeId: t.id,
              symbol: t.symbol,
              currentPrice: t.currentPrice,
              profit: parseFloat(t.profit.toFixed(2)),
              timestamp: Date.now(),
            });
          }

          // Account equity updates
          const accountIds = [...new Set(trades.map((t) => t.account_id))];

          for (const accountId of accountIds) {
            const { data: account } = await supabase
              .from('accounts')
              .select('*')
              .eq('id', accountId)
              .single();

            if (!account) continue;

            const acctTrades = trades.filter((t) => t.account_id === accountId);
            const totalPnL = acctTrades.reduce((s, t) => s + t.profit, 0);

            const balance = parseFloat(account.balance || 0);
            const margin = parseFloat(account.margin || 0);
            const equity = balance + totalPnL;
            const freeMargin = equity - margin;

            await supabase
              .from('accounts')
              .update({ profit: totalPnL, equity, free_margin: freeMargin })
              .eq('id', accountId);

            const payload = { accountId, balance, equity, profit: totalPnL, freeMargin, margin, timestamp: Date.now() };
            this.io.to(`account:${accountId}`).emit('account:update', payload);
            this.io.to(`user:${userId}`).emit('account:update', payload);
          }
        }
      } catch (error) {
        console.error('P&L update error:', error.message);
      }
    }, 3000); // 3s interval (was 2s)

    console.log('💹 P&L updates started (3s interval, batched queries)');
  }

  /* ────────── SL / TP check ────────── */
  startSLTPCheck() {
    this.slTpCheckInterval = setInterval(async () => {
      try {
        const { data: trades } = await supabase
          .from('trades')
          .select('*')
          .eq('status', 'open')
          .or('stop_loss.gt.0,take_profit.gt.0');

        if (!trades || trades.length === 0) return;

        const uniqueSymbols = [...new Set(trades.map((t) => t.symbol))];
        const { data: prices } = await supabase
          .from('symbols')
          .select('symbol, bid, ask')
          .in('symbol', uniqueSymbols);

        if (!prices) return;
        const pm = {};
        prices.forEach((p) => { pm[p.symbol] = p; });

        for (const trade of trades) {
          const sp = pm[trade.symbol];
          if (!sp) continue;

          const currentPrice =
            trade.trade_type === 'buy' ? parseFloat(sp.bid) : parseFloat(sp.ask);

          const sl = parseFloat(trade.stop_loss);
          const tp = parseFloat(trade.take_profit);
          let shouldClose = false;
          let reason = '';

          if (sl > 0) {
            if (trade.trade_type === 'buy' && currentPrice <= sl) { shouldClose = true; reason = 'SL'; }
            if (trade.trade_type === 'sell' && currentPrice >= sl) { shouldClose = true; reason = 'SL'; }
          }
          if (!shouldClose && tp > 0) {
            if (trade.trade_type === 'buy' && currentPrice >= tp) { shouldClose = true; reason = 'TP'; }
            if (trade.trade_type === 'sell' && currentPrice <= tp) { shouldClose = true; reason = 'TP'; }
          }

          if (shouldClose) {
            // Inline close logic to avoid circular dependency
            const direction = trade.trade_type === 'buy' ? 1 : -1;
            const pnl = (currentPrice - parseFloat(trade.open_price)) * direction * parseFloat(trade.quantity) - parseFloat(trade.brokerage || 0);
            const now = new Date().toISOString();

            await supabase.from('trades').update({
              close_price: currentPrice, profit: pnl, status: 'closed', close_time: now,
            }).eq('id', trade.id);

            const { data: acct } = await supabase.from('accounts').select('*').eq('id', trade.account_id).single();
            if (acct) {
              const newBal = parseFloat(acct.balance) + pnl;
              const newMargin = Math.max(0, parseFloat(acct.margin) - parseFloat(trade.margin || 0));
              await supabase.from('accounts').update({
                balance: newBal, margin: newMargin, free_margin: newBal - newMargin,
              }).eq('id', acct.id);
            }

            console.log(`✅ ${reason} triggered for trade #${trade.id} at ${currentPrice}`);
          }
        }
      } catch (e) {
        console.error('SL/TP check error:', e.message);
      }
    }, 3000);

    console.log('🛡️  SL/TP check started (3s interval)');
  }

  stop() {
    if (this.pnlUpdateInterval) clearInterval(this.pnlUpdateInterval);
    if (this.slTpCheckInterval) clearInterval(this.slTpCheckInterval);
    console.log('WebSocket intervals stopped');
  }
}

module.exports = SocketHandler;