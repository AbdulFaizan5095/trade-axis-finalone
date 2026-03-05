// frontend/src/services/socket.js
import { io } from 'socket.io-client';

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || 'http://localhost:5000';

class SocketService {
  socket = null;
  isConnecting = false;
  connectionAttempt = 0;
  reconnectTimer = null;
  keepAliveTimer = null;

  connect(token) {
    if (this.socket?.connected) return this.socket;
    if (this.isConnecting && this.socket) return this.socket;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.isConnecting = true;
    this.connectionAttempt++;
    const currentAttempt = this.connectionAttempt;

    this.socket = io(SOCKET_URL, {
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 100,          // ✅ was 5 → 100
      reconnectionDelay: 1000,
      reconnectionDelayMax: 15000,        // ✅ longer max
      timeout: 20000,                     // ✅ longer for Render cold start
      forceNew: false,
    });

    this.socket.on('connect', () => {
      if (currentAttempt === this.connectionAttempt) {
        console.log('✅ WebSocket connected:', this.socket.id);
        this.isConnecting = false;
        this._startKeepAlive();
      }
    });

    this.socket.on('connect_error', (error) => {
      console.warn('⚠️ WS connect error:', error.message);
      this.isConnecting = false;
    });

    this.socket.on('disconnect', (reason) => {
      console.log('❌ WS disconnected:', reason);
      this.isConnecting = false;
      this._stopKeepAlive();
    });

    this.socket.on('reconnect', (attemptNumber) => {
      console.log('🔄 WS reconnected after', attemptNumber, 'attempts');
      this._startKeepAlive();
    });

    this.socket.on('reconnect_error', (error) => {
      console.warn('⚠️ WS reconnect error:', error.message);
    });

    return this.socket;
  }

  /* ── Keep-alive: ping every 25s to prevent Render/proxy idle timeout ── */
  _startKeepAlive() {
    this._stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      if (this.socket?.connected) {
        this.socket.emit('ping');
      }
    }, 25000);
  }

  _stopKeepAlive() {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  disconnect() {
    this._stopKeepAlive();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (!this.socket) return;
    if (this.socket.connected) this.socket.disconnect();
    this.socket.removeAllListeners();
    this.socket = null;
    this.isConnecting = false;
  }

  safeDisconnect() {
    if (!this.socket) return;
    if (this.isConnecting) {
      this.reconnectTimer = setTimeout(() => {
        if (this.socket && !this.socket.connected) this.disconnect();
      }, 200);
      return;
    }
    this.disconnect();
  }

  subscribe(event, callback) {
    if (this.socket) {
      this.socket.off(event);
      this.socket.on(event, callback);
    }
  }

  unsubscribe(event, callback) {
    if (this.socket) {
      callback ? this.socket.off(event, callback) : this.socket.off(event);
    }
  }

  emit(event, data) {
    if (this.socket?.connected) {
      this.socket.emit(event, data);
    }
  }

  subscribeSymbols(symbols) {
    if (!symbols || symbols.length === 0) return;
    if (this.socket?.connected) {
      this.emit('subscribe:symbols', symbols);
    } else {
      this.socket?.once('connect', () => { this.emit('subscribe:symbols', symbols); });
    }
  }

  unsubscribeSymbols(symbols) {
    if (!symbols || symbols.length === 0) return;
    this.emit('unsubscribe:symbols', symbols);
  }

  subscribeAccount(accountId) {
    if (!accountId) return;
    this.emit('subscribe:account', accountId);
  }

  unsubscribeAccount(accountId) {
    if (!accountId) return;
    this.emit('unsubscribe:account', accountId);
  }

  requestQuote(symbol) { this.emit('get:quote', symbol); }
  ping()               { this.emit('ping'); }
  isConnected()        { return this.socket?.connected || false; }
  getSocketId()        { return this.socket?.id || null; }
}

const socketService = new SocketService();
export default socketService;