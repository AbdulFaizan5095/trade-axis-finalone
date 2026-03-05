// Handle uncaught errors — prevent server crash
process.on('uncaughtException', (err) => {
  console.error('🚨 UNCAUGHT EXCEPTION:', err.message);
  console.error(err.stack);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('🚨 UNHANDLED REJECTION:', reason);
});

// backend/src/server.js
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const cron = require('node-cron');

const { testConnection } = require('./config/supabase');

const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const accountRoutes = require('./routes/accounts');
const transactionRoutes = require('./routes/transactions');
const marketRoutes = require('./routes/market');
const tradingRoutes = require('./routes/trading');
const watchlistRoutes = require('./routes/watchlists');

const SocketHandler = require('./websocket/socketHandler');

const kiteService = require('./services/kiteService');
const kiteStreamService = require('./services/kiteStreamService');
const weeklySettlementService = require('./services/weeklySettlementService');

const app = express();
const server = http.createServer(app);

const isDev = process.env.NODE_ENV === 'development';

// ✅ CORS Configuration
const corsOptions = {
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

// ✅ Socket.IO with open CORS + optimised settings
const io = new Server(server, {
  cors: {
    origin: true,
    methods: ['GET', 'POST'],
    credentials: true,
  },
  transports: ['websocket', 'polling'],
  pingTimeout: 60000,
  pingInterval: 25000,
  maxHttpBufferSize: 1e6,           // 1MB max message
  allowUpgrades: true,              // allow polling → websocket upgrade
  perMessageDeflate: {              // compress large messages
    threshold: 1024,
  },
});

const socketHandler = new SocketHandler(io);

app.set('io', io);
app.set('socketHandler', socketHandler);

app.use(helmet());
app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));
app.use(compression());

if (isDev) app.use(morgan('dev'));

// ✅ Routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/accounts', accountRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/market', marketRoutes);
app.use('/api/trading', tradingRoutes);
app.use('/api/watchlists', watchlistRoutes);

// ✅ Health check (also used by keep-alive pinger)
app.get('/health', async (req, res) => {
  const dbConnected = await testConnection();
  res.json({
    success: true,
    message: 'Trade Axis API',
    database: dbConnected ? 'connected' : 'disconnected',
    websocket: 'active',
    connectedClients: io.engine.clientsCount,
    kite: kiteStreamService.status(),
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// ✅ Version check (for APK auto-update)
app.get('/api/version', (req, res) => {
  res.json({ version: '1.0.0', minVersion: '1.0.0' });
});

app.get('/api', (req, res) => {
  res.json({
    success: true,
    message: 'Trade Axis API v1.0',
    endpoints: {
      auth: '/api/auth',
      admin: '/api/admin',
      accounts: '/api/accounts',
      transactions: '/api/transactions',
      market: '/api/market',
      trading: '/api/trading',
      watchlists: '/api/watchlists',
    },
  });
});

app.use('*', (req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ success: false, message: 'Server error' });
});

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  const dbConnected = await testConnection();
  if (!dbConnected) {
    console.error('❌ Database connection failed');
    process.exit(1);
  }

  server.listen(PORT, async () => {
    console.log('');
    console.log('🚀 ══════════════════════════════════════════════════════════');
    console.log('   TRADE AXIS SERVER (HTTP + WebSocket)');
    console.log('══════════════════════════════════════════════════════════════');
    console.log(`   📍 HTTP: http://localhost:${PORT}`);
    console.log(`   ⚡ WS : ws://localhost:${PORT}`);
    console.log(`   🌍 ENV: ${process.env.NODE_ENV}`);
    console.log('══════════════════════════════════════════════════════════════');
    console.log('');

    // ✅ Weekly settlement cron (Saturday 01:00 IST)
    const cronExpr = process.env.SETTLEMENT_CRON || '0 1 * * 6';
    const tz = process.env.SETTLEMENT_TIMEZONE || 'Asia/Kolkata';

    cron.schedule(cronExpr, async () => {
      console.log('⏰ Running scheduled weekly settlement...');
      await weeklySettlementService.runSettlement();
    }, { timezone: tz });

    console.log(`⏰ Weekly settlement scheduled: "${cronExpr}" (${tz})`);

    // ✅ Kite auto-start (if token exists in DB)
    if (String(process.env.KITE_AUTO_START || 'true') === 'true') {
      try {
        await kiteService.init();
        if (kiteService.isSessionReady()) {
          const result = await kiteStreamService.start(io);
          console.log('✅ Kite stream auto-start result:', result);
        } else {
          console.log('ℹ️  Kite session not ready. Admin must create session daily.');
        }
      } catch (e) {
        console.log('ℹ️  Kite stream not started:', e.message);
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // ✅ KEEP-ALIVE: Prevent Render free tier from sleeping
    //    Pings own /health endpoint every 13 minutes
    //    (Render sleeps after 15 min of no inbound requests)
    // ═══════════════════════════════════════════════════════════════
    const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
    if (RENDER_URL) {
      const KEEP_ALIVE_MS = 13 * 60 * 1000; // 13 minutes

      const keepAlive = async () => {
        try {
          const response = await fetch(`${RENDER_URL}/health`);
          const data = await response.json();
          console.log(
            `🏓 Keep-alive OK | Clients: ${data.connectedClients} | ` +
            `Kite: ${data.kite?.running ? '🟢 LIVE' : '🔴 OFF'} | ` +
            `Uptime: ${data.uptime}s`
          );
        } catch (err) {
          console.error('🏓 Keep-alive failed:', err.message);
        }
      };

      // First ping after 1 minute (give server time to fully boot)
      setTimeout(() => {
        keepAlive();
        setInterval(keepAlive, KEEP_ALIVE_MS);
      }, 60 * 1000);

      console.log(`🏓 Keep-alive pinger enabled for: ${RENDER_URL} (every 13 min)`);
    } else {
      console.log('ℹ️  RENDER_EXTERNAL_URL not set — keep-alive pinger disabled');
      console.log('   Set RENDER_EXTERNAL_URL=https://your-app.onrender.com in .env');
    }

    // ═══════════════════════════════════════════════════════════════
    // ✅ KITE STREAM HEALTH MONITOR
    //    Every 5 minutes, check if Kite stream is alive
    //    If it dropped, attempt restart
    // ═══════════════════════════════════════════════════════════════
    setInterval(async () => {
      try {
        const status = kiteStreamService.status();

        // If stream should be running but isn't
        if (!status.running && kiteService.isSessionReady()) {
          console.log('🔄 Kite stream is down but session is ready — restarting...');
          const result = await kiteStreamService.start(io);
          console.log('🔄 Kite stream restart result:', result);
        }

        // If stream is running but no tick received in 5 minutes (market hours)
        if (status.running && status.lastTickAt) {
          const lastTick = new Date(status.lastTickAt).getTime();
          const now = Date.now();
          const minutesSinceLastTick = (now - lastTick) / 60000;

          // Check if we're in market hours (IST 9:00 - 23:30 for MCX)
          const istHour = new Date().toLocaleString('en-US', {
            timeZone: 'Asia/Kolkata',
            hour: 'numeric',
            hour12: false,
          });
          const hour = parseInt(istHour);
          const isMarketHours = hour >= 9 && hour < 24;

          if (isMarketHours && minutesSinceLastTick > 5) {
            console.log(`⚠️  No ticks for ${minutesSinceLastTick.toFixed(1)} min during market hours — restarting stream`);
            await kiteStreamService.stop();
            const result = await kiteStreamService.start(io);
            console.log('🔄 Kite stream restart result:', result);
          }
        }
      } catch (e) {
        console.error('Kite health check error:', e.message);
      }
    }, 5 * 60 * 1000); // Every 5 minutes

    console.log('🔍 Kite stream health monitor started (5 min interval)');
  });
};

process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down gracefully');
  socketHandler.stop?.();
  try { await kiteStreamService.stop(); } catch {}
  server.close(() => process.exit(0));
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down gracefully');
  socketHandler.stop?.();
  try { await kiteStreamService.stop(); } catch {}
  server.close(() => process.exit(0));
});

startServer();