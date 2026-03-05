// backend/src/routes/admin.js
const express = require('express');
const router = express.Router();

const { protect, adminOnly } = require('../middleware/auth');
const adminController = require('../controllers/adminController');
const kiteStreamService = require('../services/kiteStreamService');

// All routes require authentication and admin role
router.use(protect);
router.use(adminOnly);

// Users
router.get('/users', adminController.listUsers);
router.post('/users', adminController.createUser);
router.patch('/users/:id/active', adminController.setUserActive);
router.post('/users/:id/reset-password', adminController.resetPassword);

// Trading settings
router.get('/leverage-options', adminController.getLeverageOptions);
router.patch('/users/:id/leverage', adminController.updateUserLeverage);
router.patch('/users/:id/brokerage', adminController.updateBrokerageRate);
router.patch('/users/:id/max-saved-accounts', adminController.updateMaxSavedAccounts);
router.patch('/users/:id/closing-mode', adminController.toggleClosingMode);

// Balance
router.post('/users/:id/add-balance', adminController.addBalanceToAccount);

// Withdrawals
router.get('/withdrawals', adminController.listWithdrawals);
router.post('/withdrawals/:id/approve', adminController.approveWithdrawal);
router.post('/withdrawals/:id/reject', adminController.rejectWithdrawal);

// Kite
router.get('/kite/login-url', adminController.getKiteLoginUrl);
router.post('/kite/session', adminController.createKiteSession);
router.post('/kite/sync-symbols', adminController.syncKiteSymbols);
router.post('/kite/start-stream', adminController.startKiteStream);
router.post('/kite/stop-stream', adminController.stopKiteStream);
router.get('/kite/status', adminController.kiteStatus);

// ✅ Force restart stream (rebuilds token map)
router.post('/kite/restart-stream', async (req, res) => {
  try {
    const io = req.app.get('io');

    await kiteStreamService.stop();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await kiteStreamService.buildTokenMap();
    const result = await kiteStreamService.start(io);

    res.json({
      success: true,
      message: 'Stream restarted with fresh token map',
      result,
      status: kiteStreamService.status(),
    });
  } catch (error) {
    console.error('Restart stream error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ✅ Debug: Check token subscription details
router.get('/kite/debug-tokens', async (req, res) => {
  try {
    const tokenMap = kiteStreamService.tokenToSymbols || new Map();
    const tokens = [];

    for (const [token, symbols] of tokenMap) {
      tokens.push({ token, symbols, count: symbols.length });
    }

    res.json({
      success: true,
      status: kiteStreamService.status(),
      totalTokens: tokens.length,
      sampleTokens: tokens.slice(0, 30),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;