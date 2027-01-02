(function () {
  'use strict';

  // --- PAIRS & TIMEFRAMES ---
  const PAIRS = [
    { symbol: 'BTCUSDT', label: 'BTC/USDT', base: 'BTC', defaultPrice: 0, precision: 2 },
    { symbol: 'ETHUSDT', label: 'ETH/USDT', base: 'ETH', defaultPrice: 0, precision: 2 },
    { symbol: 'SOLUSDT', label: 'SOL/USDT', base: 'SOL', defaultPrice: 0, precision: 2 },
    { symbol: 'BNBUSDT', label: 'BNB/USDT', base: 'BNB', defaultPrice: 0, precision: 2 },
  ];

  const TIMEFRAMES = ['1m', '5m', '15m', '1h'];

  const PYTHON_BRIDGE_CODE = `# 1. Install dependensi di Termux / Linux / VPS
pip install flask flask-cors requests

# 2. Unduh skrip bridge resmi (tanpa API key di kode)
curl -O https://life.btcm.my.id/bridge_bitget.py

# 3. Buat token pengaman acak untuk menghubungkan web ke bridge
export BRIDGE_AUTH_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
echo "Salin token ini ke form Bridge Auth Token: $BRIDGE_AUTH_TOKEN"

# 4. Isi kredensial Bitget HANYA di Termux / VPS (matikan izin Withdraw!)
export BITGET_API_KEY="isi_api_key_bitget_kamu"
export BITGET_SECRET_KEY="isi_secret_key_bitget_kamu"
export BITGET_PASSPHRASE="isi_passphrase_bitget_kamu"
export BITGET_MARKET_MODE="futures"   # futures atau spot
export BITGET_MARGIN_MODE="isolated"  # isolated atau crossed
export MAX_ORDER_USDT="50"            # batas aman per order
export MAX_LEVERAGE="5"               # batas aman leverage
export BITGET_PAPER_TRADING="false"   # true jika pakai Demo Key
export BRIDGE_DRY_RUN="false"         # true untuk tes payload saja
export BOT_AUTO_START="false"         # true agar Bot 24/7 langsung aktif saat start

# 5. Jalankan server bridge (opsional di Termux: termux-wake-lock agar tidak sleep)
HOST=127.0.0.1 PORT=5000 python3 bridge_bitget.py

# 6. Buka HTTPS tunnel (Cloudflare Tunnel) agar bisa diakses dari https://life.btcm.my.id
# cloudflared tunnel --url http://127.0.0.1:5000`;

  const BITGET_REST_BASE = 'https://api.bitget.com';
  const BITGET_WS_PUBLIC_URL = 'wss://ws.bitget.com/v2/ws/public';
  const BITGET_SPOT_GRANULARITY = { '1m': '1min', '5m': '5min', '15m': '15min', '1h': '1h' };
  const BITGET_FUTURES_GRANULARITY = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H' };
  const BITGET_WS_CANDLE_CHANNEL = { '1m': 'candle1m', '5m': 'candle5m', '15m': 'candle15m', '1h': 'candle1H' };
  const WS_PING_INTERVAL_MS = 25000;
  const WS_STALE_TIMEOUT_MS = 60000;
  const WS_RECONNECT_MAX_MS = 15000;
  const REST_POLL_FALLBACK_MS = 5000;

  // --- SAFE LOCAL STORAGE (ONLY FOR NON-CLOUD KEYS: groq_api_key, bridge_url) ---
  function safeGet(key, fallback) {
    try {
      const val = window.localStorage.getItem(key);
      if (!val) return fallback;
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }

  function safeSet(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Abaikan jika storage diblokir browser
    }
  }

  // --- HOST BRIDGE ---
  function host() {
    return window.LifeOSHost || null;
  }

  function esc(str) {
    const h = host();
    if (h && typeof h.escapeHtml === 'function') return h.escapeHtml(str);
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function toast(msg, type) {
    const h = host();
    if (h && typeof h.showToast === 'function') h.showToast(msg, type || 'success');
  }

  function formatIdrApprox(usdVal) {
    const h = host();
    if (!h || typeof h.getUsdIdrRate !== 'function' || typeof h.formatIDR !== 'function') {
      return '≈ Rp -';
    }
    const rate = Number(h.getUsdIdrRate()) || 0;
    const n = Number(usdVal) || 0;
    const absIdr = Math.abs(n) * rate;
    const prefix = n < 0 ? '-' : n > 0 ? '' : '';
    return `≈ ${prefix}${h.formatIDR(absIdr)}`;
  }

  function formatIdrSignedApprox(usdVal) {
    const h = host();
    if (!h || typeof h.getUsdIdrRate !== 'function' || typeof h.formatIDR !== 'function') {
      return '≈ Rp -';
    }
    const rate = Number(h.getUsdIdrRate()) || 0;
    const n = Number(usdVal) || 0;
    const absIdr = Math.abs(n) * rate;
    const sign = n >= 0 ? '+' : '-';
    return `≈ ${sign}${h.formatIDR(absIdr)}`;
  }

  function formatUsd(val, digits) {
    const d = typeof digits === 'number' ? digits : 2;
    const n = Number(val) || 0;
    return n.toLocaleString('en-US', {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });
  }

  function formatSignedUsd(val) {
    const n = Number(val) || 0;
    const sign = n >= 0 ? '+' : '-';
    return `${sign}$${formatUsd(Math.abs(n), 2)}`;
  }

  function isValidHttpUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    return /^https?:\/\/.+/i.test(trimmed);
  }

  function getPrecisionForPrice(price) {
    const p = Number(price) || 0;
    if (p > 0 && p < 1) return 4;
    if (p > 0 && p < 10) return 4;
    return 2;
  }

  // --- TECHNICAL INDICATORS ---
  function calcEMA(data, period) {
    if (!data || data.length === 0) return [];
    const k = 2 / (period + 1);
    const ema = [data[0]];
    for (let i = 1; i < data.length; i++) {
      ema.push(data[i] * k + ema[i - 1] * (1 - k));
    }
    return ema;
  }

  function calcRSI(closes, period) {
    const p = period || 14;
    if (!closes || closes.length <= p) return 50;
    let gains = 0;
    let losses = 0;
    for (let i = closes.length - p; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    if (losses === 0) return 100;
    const rs = gains / p / (losses / p);
    return 100 - 100 / (1 + rs);
  }

  // --- FEE, SLIPPAGE & FUNDING HELPER ---
  function calcNetTrade({
    side,
    entryPrice,
    exitPrice,
    amountUsdt,
    leverage = 1,
    feePct = 0.1,
    slippagePct = 0.05,
    fundingPct = 0,
  }) {
    const notionalOpen = amountUsdt * leverage;
    const size = notionalOpen / Math.max(entryPrice, 0.000001);
    const notionalExit = size * exitPrice;
    const grossPnl =
      side === 'BUY' ? (exitPrice - entryPrice) * size : (entryPrice - exitPrice) * size;
    const entryFee = notionalOpen * (feePct / 100);
    const exitFee = notionalExit * (feePct / 100);
    const slippageCost = (notionalOpen + notionalExit) * (slippagePct / 200);
    const fundingCost = notionalOpen * (fundingPct / 100);
    const totalCosts = entryFee + exitFee + slippageCost + fundingCost;
    const netPnl = grossPnl - totalCosts;
    return { grossPnl, entryFee, exitFee, slippageCost, fundingCost, totalCosts, netPnl };
  }

  // --- SCREENER TOP GAINER & LOSER (BITGET V2) ---
  function pickCandidates(tickers24h) {
    const usdtPairs = (Array.isArray(tickers24h) ? tickers24h : [])
      .filter((t) => {
        if (!t || !t.symbol || !String(t.symbol).endsWith('USDT')) return false;
        const vol = parseFloat(t.usdtVolume || t.quoteVolume || 0);
        const price = parseFloat(t.lastPr || 0);
        return Number.isFinite(vol) && vol > 5_000_000 && Number.isFinite(price) && price > 0;
      })
      .map((t) => {
        const rawChange = parseFloat(t.change24h || 0);
        return {
          symbol: String(t.symbol).toUpperCase(),
          price: parseFloat(t.lastPr || 0),
          changePct: Number.isFinite(rawChange) ? rawChange * 100 : 0,
          volumeUsdt: parseFloat(t.usdtVolume || t.quoteVolume || 0),
        };
      });

    const sorted = [...usdtPairs].sort((a, b) => b.changePct - a.changePct);
    const topGainers = sorted.slice(0, 5);
    const topLosers = sorted.slice(-5).reverse();

    const scoreItem = (item) => {
      const setup =
        item.changePct >= 4 && item.changePct <= 18
          ? 'PULLBACK_LONG'
          : item.changePct <= -4 && item.changePct >= -18
          ? 'OVERSOLD_BOUNCE'
          : 'WATCH_ONLY';
      return Object.assign({}, item, { setup });
    };

    return {
      topGainers: topGainers.map(scoreItem),
      topLosers: topLosers.map(scoreItem),
    };
  }

  // --- DEFAULT PERSISTENT STATE ---
  function defaultPersistentState() {
    return {
      balance: 1000,
      positions: [],
      tradeHistory: [],
      selectedPair: Object.assign({}, PAIRS[2]), // Default SOL/USDT
      timeframe: '5m',
      aiEngine: 'QUANT',
      orderAmountUsdt: 100,
      leverage: 1,
      stopLossPct: 1.5,
      takeProfitPct: 3.0,
      dailyLossLimitUsdt: 50,
      feePct: 0.1,
      slippagePct: 0.05,
      fundingPct: 0.0,
      autoPickScreener: false,
      autoSyncWallet: true,
    };
  }

  function sanitizePersistentState(raw) {
    const def = defaultPersistentState();
    if (!raw || typeof raw !== 'object') return def;
    const sp = raw.selectedPair && raw.selectedPair.symbol
      ? {
          symbol: String(raw.selectedPair.symbol).toUpperCase(),
          label: String(raw.selectedPair.label || raw.selectedPair.symbol.replace('USDT', '') + '/USDT'),
          base: String(raw.selectedPair.base || raw.selectedPair.symbol.replace('USDT', '')),
          defaultPrice: Number(raw.selectedPair.defaultPrice) > 0 ? Number(raw.selectedPair.defaultPrice) : 0,
          precision: Number.isInteger(raw.selectedPair.precision) ? raw.selectedPair.precision : 2,
        }
      : def.selectedPair;
    return {
      balance: Number.isFinite(Number(raw.balance)) ? Math.max(0, Number(raw.balance)) : def.balance,
      positions: Array.isArray(raw.positions) ? raw.positions.slice(0, 50) : [],
      tradeHistory: Array.isArray(raw.tradeHistory) ? raw.tradeHistory.slice(0, 50) : [],
      selectedPair: sp,
      timeframe: TIMEFRAMES.includes(raw.timeframe) ? raw.timeframe : def.timeframe,
      aiEngine: raw.aiEngine === 'GROQ' ? 'GROQ' : 'QUANT',
      orderAmountUsdt: Math.max(1, Number(raw.orderAmountUsdt) || def.orderAmountUsdt),
      leverage: Math.min(20, Math.max(1, Number(raw.leverage) || def.leverage)),
      stopLossPct: Math.max(0.1, Number(raw.stopLossPct) || def.stopLossPct),
      takeProfitPct: Math.max(0.1, Number(raw.takeProfitPct) || def.takeProfitPct),
      dailyLossLimitUsdt: Math.max(0.5, Number(raw.dailyLossLimitUsdt) || def.dailyLossLimitUsdt),
      feePct: Math.max(0, Number.isFinite(Number(raw.feePct)) ? Number(raw.feePct) : def.feePct),
      slippagePct: Math.max(0, Number.isFinite(Number(raw.slippagePct)) ? Number(raw.slippagePct) : def.slippagePct),
      fundingPct: Number.isFinite(Number(raw.fundingPct)) ? Number(raw.fundingPct) : def.fundingPct,
      autoPickScreener: Boolean(raw.autoPickScreener),
      autoSyncWallet: raw.autoSyncWallet === undefined ? true : Boolean(raw.autoSyncWallet),
    };
  }

  // --- MODULE STATE ---
  let pState = defaultPersistentState();

  const priceMap = {};

  // Ephemeral runtime state (not synced to Firestore)
  let candles = [];
  let livePrice = 0;
  let feedMode = 'IDLE'; // IDLE | CONNECTING | LIVE | RECONNECTING | DISCONNECTED
  let agentActive = false;
  let signals = [];
  let screener = { topGainers: [], topLosers: [] };
  let screenerFilter = 'ALL'; // ALL | GAINERS | LOSERS
  let logs = [
    {
      id: Date.now(),
      time: new Date().toLocaleTimeString('id-ID'),
      type: 'INFO',
      text: 'Terminal siap. Buka tab Trading AI untuk menghubungkan stream Bitget Live.',
    },
  ];

  let rightTab = 'positions'; // positions | screener | history
  let mobileTab = 'chart'; // chart | positions | logs

  // Exchange Bridge modal state (API keys stay on Termux/VPS, NEVER in browser or Firestore!)
  let apiTab = 'bitget'; // bitget | bridge
  let execMode = 'PAPER'; // PAPER | LIVE
  let marketType = String(safeGet('bridge_market_type', 'USDT-FUTURES') || 'USDT-FUTURES');
  if (marketType !== 'SPOT' && marketType !== 'USDT-FUTURES') marketType = 'USDT-FUTURES';
  let bridgeUrl = String(safeGet('bridge_url', '') || '');
  let bridgeToken = String(safeGet('bridge_auth_token', '') || '');
  let groqApiKey = String(safeGet('groq_api_key', '') || '');
  let showBridgeToken = false;
  let showGroqKey = false;
  let exchangeStatus = 'PAPER'; // PAPER | BITGET_LIVE
  let exchangeBalance = null;
  let bridgeCaps = null; // { maxOrderUsdt, maxLeverage, paperTrading, dryRun, posMode, supportsServerBot }
  let serverBotState = null; // { ok, running, config, state, logs }
  let serverBotSupported = null; // true | false | null
  let serverBotBusy = false;
  let liveTradeStats = null; // { total_trades, wins, losses, breakeven, win_rate, realized_net_pnl, source }
  let liveTradeHistory = [];
  const closingPosIds = new Set();

  // Lifecycle & timers
  let initialized = false;
  let isTabActive = false;
  let hasStartedFeed = false;
  let ws = null;
  let wsPingTimer = null;
  let wsReconnectTimer = null;
  let wsReconnectAttempts = 0;
  let wsLastMsgTs = 0;
  let restPollTimer = null;
  let screenerTimer = null;
  let agentTimer = null;
  let walletTimer = null;
  let lastSignalTime = 0;
  let feedToken = 0;
  let rafId = null;
  let lastChartDrawTs = 0;
  let pendingChartRedraw = false;
  let slTpBusy = false;

  // --- PERSISTENCE ---
  function persistState() {
    const h = host();
    pState.positions = pState.positions.slice(0, 50);
    pState.tradeHistory = pState.tradeHistory.slice(0, 50);
    if (h && typeof h.saveTradingState === 'function') {
      h.saveTradingState({
        balance: pState.balance,
        positions: pState.positions,
        tradeHistory: pState.tradeHistory,
        selectedPair: pState.selectedPair,
        timeframe: pState.timeframe,
        aiEngine: pState.aiEngine,
        orderAmountUsdt: pState.orderAmountUsdt,
        leverage: pState.leverage,
        stopLossPct: pState.stopLossPct,
        takeProfitPct: pState.takeProfitPct,
        dailyLossLimitUsdt: pState.dailyLossLimitUsdt,
        feePct: pState.feePct,
        slippagePct: pState.slippagePct,
        fundingPct: pState.fundingPct,
        autoPickScreener: pState.autoPickScreener,
        autoSyncWallet: pState.autoSyncWallet,
      });
    }
  }

  function addLog(type, text) {
    logs = [
      {
        id: Date.now() + Math.random(),
        time: new Date().toLocaleTimeString('id-ID'),
        type,
        text: String(text || ''),
      },
      ...logs.slice(0, 59),
    ];
    if (isTabActive) renderLogs();
  }

  function getMarkPrice(pos) {
    if (!pos) return livePrice;
    if (execMode === 'LIVE' && Number(pos.markPrice) > 0) return Number(pos.markPrice);
    const sym = String(pos.rawSymbol || '').toUpperCase();
    if (sym === pState.selectedPair.symbol) return livePrice;
    if (Number(priceMap[sym]) > 0) return Number(priceMap[sym]);
    return Number(pos.entryPrice) || livePrice;
  }

  function getDerivedIndicators() {
    const closes = candles.map((c) => c.close);
    const ema9 = calcEMA(closes, 9);
    const ema21 = calcEMA(closes, 21);
    const rsi14 = calcRSI(closes, 14);
    return { closes, ema9, ema21, rsi14 };
  }

  function computeTradeStats(historyList, sourceLabel) {
    const rows = Array.isArray(historyList) ? historyList : [];
    let wins = 0;
    let losses = 0;
    let breakeven = 0;
    let realized = 0;
    rows.forEach((t) => {
      const net = Number(t && t.netPnl) || 0;
      realized += net;
      if (net > 0) wins++;
      else if (net < 0) losses++;
      else breakeven++;
    });
    const total = rows.length;
    const winRate = total > 0 ? Math.round((wins / total) * 1000) / 10 : 0;
    return {
      total_trades: total,
      wins,
      losses,
      breakeven,
      win_rate: winRate,
      realized_net_pnl: realized,
      source: sourceLabel || 'paper',
    };
  }

  function getActiveTradeHistory() {
    if (execMode === 'LIVE') return liveTradeHistory;
    return pState.tradeHistory;
  }

  function getActiveTradeStats() {
    if (execMode === 'LIVE') {
      if (liveTradeStats && typeof liveTradeStats === 'object') return liveTradeStats;
      return computeTradeStats(liveTradeHistory, 'bitget_pending');
    }
    return computeTradeStats(pState.tradeHistory, 'paper');
  }

  function getRealizedNetPnl() {
    if (execMode === 'LIVE') {
      return liveTradeStats && Number.isFinite(Number(liveTradeStats.realized_net_pnl))
        ? Number(liveTradeStats.realized_net_pnl)
        : 0;
    }
    return pState.tradeHistory.reduce((acc, t) => acc + (Number(t.netPnl) || 0), 0);
  }

  function getTotalUnrealizedNetPnl() {
    return pState.positions.reduce((sum, p) => {
      if (execMode === 'LIVE' && typeof p.unrealizedPnl === 'number' && Number.isFinite(p.unrealizedPnl)) {
        return sum + p.unrealizedPnl;
      }
      const calc = calcNetTrade({
        side: p.side,
        entryPrice: Number(p.entryPrice) || 0,
        exitPrice: getMarkPrice(p),
        amountUsdt: Number(p.amountUsdt) || 0,
        leverage: Number(p.leverage) || 1,
        feePct: pState.feePct,
        slippagePct: pState.slippagePct,
        fundingPct: pState.fundingPct,
      });
      return sum + calc.netPnl;
    }, 0);
  }

  // --- BITGET V2 MARKET DATA, WEBSOCKET & SCREENER (NO SIMULATION) ---
  let screenerErrorLogged = false;

  function getBitgetInstType() {
    return marketType === 'SPOT' ? 'SPOT' : 'USDT-FUTURES';
  }

  function getBitgetRestGranularity(tf, instType) {
    const map = instType === 'SPOT' ? BITGET_SPOT_GRANULARITY : BITGET_FUTURES_GRANULARITY;
    return map[tf] || (instType === 'SPOT' ? '5min' : '5m');
  }

  function getBitgetWsCandleChannel(tf) {
    return BITGET_WS_CANDLE_CHANNEL[tf] || 'candle5m';
  }

  function parseBitgetCandleRow(row) {
    if (!Array.isArray(row) || row.length < 5) return null;
    const tsMs = Number(row[0]);
    const open = parseFloat(row[1]);
    const high = parseFloat(row[2]);
    const low = parseFloat(row[3]);
    const close = parseFloat(row[4]);
    if (
      !Number.isFinite(tsMs) ||
      tsMs <= 0 ||
      !Number.isFinite(open) ||
      open <= 0 ||
      !Number.isFinite(high) ||
      high <= 0 ||
      !Number.isFinite(low) ||
      low <= 0 ||
      !Number.isFinite(close) ||
      close <= 0
    ) {
      return null;
    }
    return {
      time: Math.floor(tsMs / 1000),
      open,
      high,
      low,
      close,
    };
  }

  function parseBitgetCandles(rows) {
    if (!Array.isArray(rows)) return [];
    const byTime = new Map();
    rows.forEach((row) => {
      const parsed = parseBitgetCandleRow(row);
      if (parsed) byTime.set(parsed.time, parsed);
    });
    return Array.from(byTime.values())
      .sort((a, b) => a.time - b.time)
      .slice(-60);
  }

  function upsertBitgetCandles(rows, symbol) {
    const incoming = parseBitgetCandles(rows);
    if (incoming.length === 0) return;
    const byTime = new Map();
    candles.forEach((c) => byTime.set(c.time, c));
    incoming.forEach((c) => byTime.set(c.time, c));
    candles = Array.from(byTime.values())
      .sort((a, b) => a.time - b.time)
      .slice(-60);

    const newestIncoming = incoming[incoming.length - 1];
    const newestOverall = candles[candles.length - 1];
    if (newestOverall && newestIncoming.time >= newestOverall.time) {
      livePrice = newestOverall.close;
      priceMap[symbol] = livePrice;
      checkAutoSlTp();
    }
    scheduleThrottledTickRender();
  }

  async function fetchBitgetCandles(symbol, tf, instType) {
    const granularity = getBitgetRestGranularity(tf, instType);
    const url =
      instType === 'SPOT'
        ? `${BITGET_REST_BASE}/api/v2/spot/market/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(granularity)}&limit=60`
        : `${BITGET_REST_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${encodeURIComponent(granularity)}&limit=60`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json || json.code !== '00000' || !Array.isArray(json.data)) {
      throw new Error((json && json.msg) || 'Respons candle Bitget tidak valid');
    }
    const parsed = parseBitgetCandles(json.data);
    if (parsed.length < 2) throw new Error('Data candle Bitget kosong');
    return parsed;
  }

  async function refreshScreener() {
    const instType = getBitgetInstType();
    const url =
      instType === 'SPOT'
        ? `${BITGET_REST_BASE}/api/v2/spot/market/tickers`
        : `${BITGET_REST_BASE}/api/v2/mix/market/tickers?productType=USDT-FUTURES`;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      if (!json || json.code !== '00000' || !Array.isArray(json.data)) {
        throw new Error((json && json.msg) || 'Respons ticker Bitget tidak valid');
      }
      json.data.forEach((t) => {
        if (t && t.symbol && String(t.symbol).endsWith('USDT')) {
          const p = parseFloat(t.lastPr);
          if (Number.isFinite(p) && p > 0) {
            priceMap[String(t.symbol).toUpperCase()] = p;
          }
        }
      });
      screener = pickCandidates(json.data);
      screenerErrorLogged = false;
    } catch (err) {
      if (!screenerErrorLogged) {
        screenerErrorLogged = true;
        const msg = err && err.message ? err.message : String(err);
        addLog('WARN', `Gagal memuat screener Bitget (${msg}). Data simulasi dinonaktifkan.`);
      }
    }

    if (pState.positions.length > 0) {
      checkAutoSlTp();
    }
    if (isTabActive) {
      renderStats();
      if (rightTab === 'screener' || rightTab === 'positions') {
        renderRightPanel();
      }
    }
  }

  function stopWsPing() {
    if (wsPingTimer) {
      clearInterval(wsPingTimer);
      wsPingTimer = null;
    }
  }

  function stopWsReconnect() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
  }

  function stopRestPollTimer() {
    if (restPollTimer) {
      clearInterval(restPollTimer);
      restPollTimer = null;
    }
  }

  function closeWs() {
    stopWsPing();
    stopWsReconnect();
    if (ws) {
      const socket = ws;
      ws = null;
      try {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      } catch {
        // ignore
      }
    }
  }

  function startRestPollTimer(token, pair, tf, instType) {
    if (restPollTimer) return;
    restPollTimer = setInterval(async () => {
      if (token !== feedToken || !hasStartedFeed) {
        stopRestPollTimer();
        return;
      }
      try {
        const fetched = await fetchBitgetCandles(pair.symbol, tf, instType);
        if (token !== feedToken) return;
        candles = fetched;
        const last = fetched[fetched.length - 1];
        livePrice = last.close;
        priceMap[pair.symbol] = livePrice;
        checkAutoSlTp();
        if (isTabActive) {
          renderStats();
          renderChart();
          renderHeaderStatus();
          if (rightTab === 'positions') renderRightPanel();
        }
      } catch {
        if (token === feedToken && feedMode !== 'LIVE' && feedMode !== 'RECONNECTING') {
          feedMode = 'DISCONNECTED';
          if (isTabActive) renderHeaderStatus();
        }
      }
    }, REST_POLL_FALLBACK_MS);
  }

  function startScreenerTimer() {
    if (screenerTimer) return;
    refreshScreener();
    screenerTimer = setInterval(refreshScreener, 30000);
  }

  function stopScreenerTimer() {
    if (screenerTimer) {
      clearInterval(screenerTimer);
      screenerTimer = null;
    }
  }

  function startWalletTimer() {
    if (walletTimer) return;
    if (!pState.autoSyncWallet || execMode !== 'LIVE') return;
    syncWalletFromBridge();
    walletTimer = setInterval(syncWalletFromBridge, 10000);
  }

  function stopWalletTimer() {
    if (walletTimer) {
      clearInterval(walletTimer);
      walletTimer = null;
    }
  }

  function restartWalletTimer() {
    stopWalletTimer();
    if (pState.autoSyncWallet && execMode === 'LIVE') {
      startWalletTimer();
    }
  }

  function scheduleThrottledTickRender() {
    if (!isTabActive) return;
    pendingChartRedraw = true;
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      const now = performance.now();
      renderStats();
      if (rightTab === 'positions') {
        renderRightPanel();
      }
      if (pendingChartRedraw && now - lastChartDrawTs >= 250) {
        pendingChartRedraw = false;
        lastChartDrawTs = now;
        renderChart();
        renderHeaderStatus();
      } else if (pendingChartRedraw) {
        // Schedule a trailing flush
        setTimeout(() => {
          if (pendingChartRedraw && isTabActive) {
            pendingChartRedraw = false;
            lastChartDrawTs = performance.now();
            renderChart();
            renderHeaderStatus();
          }
        }, 260);
      }
    });
  }

  function onPriceTick(price) {
    if (!Number.isFinite(price) || price <= 0) return;
    livePrice = price;
    priceMap[pState.selectedPair.symbol] = price;
    if (candles.length > 0) {
      const last = candles[candles.length - 1];
      last.close = price;
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
    }
    checkAutoSlTp();
    scheduleThrottledTickRender();
  }

  function scheduleWsReconnect(token, pair, tf, instType) {
    if (token !== feedToken || !hasStartedFeed) return;
    if (wsReconnectTimer) return;
    const baseDelay = Math.min(WS_RECONNECT_MAX_MS, 1000 * Math.pow(2, wsReconnectAttempts));
    const jitter = Math.floor(Math.random() * 500);
    const delay = baseDelay + jitter;
    wsReconnectAttempts = Math.min(wsReconnectAttempts + 1, 8);
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      if (token !== feedToken || !hasStartedFeed) return;
      connectBitgetWs(token, pair, tf, instType);
    }, delay);
  }

  function connectBitgetWs(token, pair, tf, instType) {
    stopWsPing();
    stopWsReconnect();
    if (ws) {
      const prev = ws;
      ws = null;
      try {
        prev.onopen = null;
        prev.onmessage = null;
        prev.onerror = null;
        prev.onclose = null;
        prev.close();
      } catch {
        // ignore
      }
    }

    const candleChannel = getBitgetWsCandleChannel(tf);
    let socket;
    try {
      socket = new WebSocket(BITGET_WS_PUBLIC_URL);
    } catch (err) {
      if (token !== feedToken) return;
      feedMode = 'DISCONNECTED';
      const msg = err && err.message ? err.message : String(err);
      addLog('WARN', `Gagal membuka WebSocket Bitget (${msg}). Mencoba reconnect...`);
      startRestPollTimer(token, pair, tf, instType);
      scheduleWsReconnect(token, pair, tf, instType);
      if (isTabActive) renderHeaderStatus();
      return;
    }

    ws = socket;
    wsLastMsgTs = Date.now();

    socket.onopen = () => {
      if (token !== feedToken) {
        try { socket.close(); } catch { /* ignore */ }
        return;
      }
      wsLastMsgTs = Date.now();
      const wasReconnecting = feedMode === 'RECONNECTING' || feedMode === 'DISCONNECTED';
      wsReconnectAttempts = 0;
      stopRestPollTimer();
      feedMode = 'LIVE';

      const subPayload = {
        op: 'subscribe',
        args: [
          { instType, channel: 'ticker', instId: pair.symbol },
          { instType, channel: candleChannel, instId: pair.symbol },
        ],
      };
      try {
        socket.send(JSON.stringify(subPayload));
      } catch {
        try { socket.close(); } catch { /* ignore */ }
        return;
      }

      addLog(
        'INFO',
        wasReconnecting
          ? `Bitget WebSocket tersambung kembali (${pair.label} • ${instType} • ${tf}).`
          : `Terhubung ke Bitget Live WebSocket (${pair.label} • ${instType} • ${tf}).`
      );
      if (isTabActive) renderHeaderStatus();

      stopWsPing();
      wsPingTimer = setInterval(() => {
        if (token !== feedToken || ws !== socket) {
          stopWsPing();
          return;
        }
        if (Date.now() - wsLastMsgTs > WS_STALE_TIMEOUT_MS) {
          try { socket.close(); } catch { /* ignore */ }
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.send('ping');
          } catch {
            try { socket.close(); } catch { /* ignore */ }
          }
        }
      }, WS_PING_INTERVAL_MS);
    };

    socket.onmessage = (evt) => {
      if (token !== feedToken) return;
      wsLastMsgTs = Date.now();
      if (evt.data === 'pong') return;
      try {
        const msg = JSON.parse(evt.data);
        if (msg && msg.event === 'error') {
          addLog('WARN', `Bitget WS error (${msg.code || '-'}): ${msg.msg || 'Unknown'}`);
          return;
        }
        const channel = msg && msg.arg && msg.arg.channel;
        if (channel === 'ticker' && Array.isArray(msg.data) && msg.data.length > 0) {
          const item = msg.data[0];
          const price = parseFloat((item && (item.lastPr || item.markPrice)) || 0);
          if (Number.isFinite(price) && price > 0) {
            if (feedMode !== 'LIVE') {
              feedMode = 'LIVE';
              stopRestPollTimer();
            }
            onPriceTick(price);
          }
        } else if (channel === candleChannel && Array.isArray(msg.data) && msg.data.length > 0) {
          if (feedMode !== 'LIVE') {
            feedMode = 'LIVE';
            stopRestPollTimer();
          }
          upsertBitgetCandles(msg.data, pair.symbol);
        }
      } catch {
        // Abaikan error parse frame
      }
    };

    socket.onerror = () => {
      if (token !== feedToken) return;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        try { socket.close(); } catch { /* ignore */ }
      }
    };

    socket.onclose = () => {
      stopWsPing();
      if (ws === socket) ws = null;
      if (token !== feedToken || !hasStartedFeed) return;
      const shouldLog = feedMode === 'LIVE' || feedMode === 'CONNECTING';
      feedMode = 'RECONNECTING';
      if (shouldLog) {
        addLog('WARN', `WebSocket Bitget terputus (${pair.label}). Menyambungkan ulang otomatis (tanpa simulasi)...`);
      }
      startRestPollTimer(token, pair, tf, instType);
      scheduleWsReconnect(token, pair, tf, instType);
      if (isTabActive) renderHeaderStatus();
    };
  }

  async function loadMarketFeed() {
    const token = ++feedToken;
    closeWs();
    stopRestPollTimer();
    wsReconnectAttempts = 0;

    const pair = pState.selectedPair;
    const tf = pState.timeframe;
    const instType = getBitgetInstType();
    candles = [];
    livePrice = Number(priceMap[pair.symbol]) > 0 ? Number(priceMap[pair.symbol]) : 0;
    feedMode = 'CONNECTING';
    if (isTabActive) renderAllTrading();

    try {
      const fetched = await fetchBitgetCandles(pair.symbol, tf, instType);
      if (token !== feedToken) return;
      candles = fetched;
      livePrice = fetched[fetched.length - 1].close;
      priceMap[pair.symbol] = livePrice;
      if (isTabActive) renderAllTrading();
    } catch (err) {
      if (token !== feedToken) return;
      const msg = err && err.message ? err.message : String(err);
      feedMode = 'RECONNECTING';
      addLog('WARN', `Gagal memuat histori candle Bitget (${msg}). Mencoba via WebSocket & polling REST Bitget...`);
      startRestPollTimer(token, pair, tf, instType);
      if (isTabActive) renderAllTrading();
    }

    connectBitgetWs(token, pair, tf, instType);
  }

  function ensureMarketStarted() {
    if (!hasStartedFeed) {
      hasStartedFeed = true;
      loadMarketFeed();
      startScreenerTimer();
      restartWalletTimer();
    } else if (!screenerTimer) {
      startScreenerTimer();
      if (!ws && !wsReconnectTimer && !restPollTimer) {
        loadMarketFeed();
      }
    } else if (!ws && !wsReconnectTimer) {
      loadMarketFeed();
    }
  }

  function stopIdleFeedsIfSafe() {
    if (!agentActive && pState.positions.length === 0) {
      feedToken++;
      closeWs();
      stopRestPollTimer();
      stopScreenerTimer();
      stopWalletTimer();
      feedMode = 'IDLE';
      hasStartedFeed = false;
    }
  }

  // --- BRIDGE SYNC & ORDER FORWARDING ---
  function bridgeHeaders(includeJson) {
    const h = {};
    if (includeJson) h['Content-Type'] = 'application/json';
    if (bridgeToken && bridgeToken.trim()) {
      h['Authorization'] = `Bearer ${bridgeToken.trim()}`;
    }
    return h;
  }

  async function syncWalletFromBridge() {
    if (execMode !== 'LIVE' || !isValidHttpUrl(bridgeUrl) || !bridgeToken.trim()) return;
    try {
      const baseUrl = bridgeUrl.trim().replace(/\/$/, '');
      const res = await fetch(`${baseUrl}/api/balance?market=${encodeURIComponent(marketType)}`, {
        headers: bridgeHeaders(false),
      });
      if (res.status === 401) {
        addLog('ERROR', 'Bridge menolak akses (401): periksa Bridge Auth Token.');
        return;
      }
      const data = await res.json();
      if (data && data.ok && typeof data.balance_usdt === 'number') {
        exchangeBalance = data.balance_usdt;
        if (Array.isArray(data.positions)) {
          pState.positions = data.positions.slice(0, 50);
          pState.positions.forEach((pos) => {
            if (pos && pos.rawSymbol && Number(pos.markPrice) > 0) {
              priceMap[String(pos.rawSymbol).toUpperCase()] = Number(pos.markPrice);
            }
          });
        }
        if (data.trade_stats && typeof data.trade_stats === 'object') {
          liveTradeStats = data.trade_stats;
        }
        if (Array.isArray(data.trade_history)) {
          liveTradeHistory = data.trade_history.slice(0, 50);
        }
        updateNavLiveDot();
        if (isTabActive) {
          renderStats();
          renderRightTabs();
          renderRightPanel();
          renderMobileTabs();
        }
      } else if (data && data.error) {
        addLog('WARN', `Sync Bitget gagal: ${data.error}`);
      }
      if (serverBotSupported !== false) {
        await syncServerBotStatus(false);
      }
    } catch {
      // Abaikan sementara jika bridge offline saat auto-sync
    }
  }

  async function syncServerBotStatus(forceCheck) {
    if (execMode !== 'LIVE' || !isValidHttpUrl(bridgeUrl) || !bridgeToken.trim()) {
      if (isTabActive) renderServerBot();
      return;
    }
    if (!forceCheck && serverBotSupported === false) {
      if (isTabActive) renderServerBot();
      return;
    }
    try {
      const baseUrl = bridgeUrl.trim().replace(/\/$/, '');
      const res = await fetch(`${baseUrl}/api/bot/status`, {
        headers: bridgeHeaders(false),
      });
      if (res.status === 404) {
        serverBotSupported = false;
        serverBotState = null;
        if (isTabActive) renderServerBot();
        return;
      }
      if (res.status === 401) {
        if (forceCheck) addLog('ERROR', 'Bridge menolak akses Bot Status (401).');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok && data && data.ok) {
        serverBotSupported = true;
        serverBotState = data;
        updateNavLiveDot();
        if (isTabActive) renderServerBot();
      }
    } catch {
      // Abaikan sementara jika bridge sedang unreachable
    }
  }

  async function startServerBot() {
    if (serverBotBusy || execMode !== 'LIVE' || !isValidHttpUrl(bridgeUrl) || !bridgeToken.trim()) return;
    serverBotBusy = true;
    if (isTabActive) renderServerBot();
    try {
      const baseUrl = bridgeUrl.trim().replace(/\/$/, '');
      const payload = {
        market: marketType,
        symbol: pState.selectedPair.symbol,
        timeframe: pState.timeframe,
        amount_usdt: Number(pState.orderAmountUsdt) || 2,
        leverage: marketType === 'SPOT' ? 1 : (Number(pState.leverage) || 1),
        sl_pct: Number(pState.stopLossPct) || 1.5,
        tp_pct: Number(pState.takeProfitPct) || 3.0,
        daily_loss_limit_usdt: Number(pState.dailyLossLimitUsdt) || 1.0,
        auto_pick_screener: Boolean(pState.autoPickScreener),
      };
      const res = await fetch(`${baseUrl}/api/bot/start`, {
        method: 'POST',
        headers: bridgeHeaders(true),
        body: JSON.stringify(payload),
      });
      if (res.status === 404) {
        serverBotSupported = false;
        addLog('ERROR', 'Endpoint /api/bot/start tidak ditemukan. Perbarui bridge_bitget.py di Termux/VPS.');
        toast('Perbarui bridge_bitget.py ke versi terbaru dulu.', 'error');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        const msg = (data && data.error) || `HTTP ${res.status}`;
        addLog('ERROR', `Gagal mengaktifkan Bot 24/7: ${msg}`);
        toast(`Gagal start Bot 24/7: ${msg}`, 'error');
        return;
      }
      serverBotSupported = true;
      serverBotState = data;
      updateNavLiveDot();
      addLog('BUY', `Bot Server 24/7 AKTIF: ${payload.symbol} (${payload.timeframe}, ${payload.market}) | $${payload.amount_usdt} ${payload.leverage}x | SL ${payload.sl_pct}% TP ${payload.tp_pct}%.`);
      toast('Bot Server 24/7 berhasil diaktifkan!');
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      addLog('ERROR', `Gagal menghubungi Bridge saat start Bot 24/7: ${msg}`);
      toast(`Gagal start Bot 24/7: ${msg}`, 'error');
    } finally {
      serverBotBusy = false;
      if (isTabActive) renderServerBot();
    }
  }

  async function stopServerBot() {
    if (serverBotBusy || execMode !== 'LIVE' || !isValidHttpUrl(bridgeUrl) || !bridgeToken.trim()) return;
    serverBotBusy = true;
    if (isTabActive) renderServerBot();
    try {
      const baseUrl = bridgeUrl.trim().replace(/\/$/, '');
      const res = await fetch(`${baseUrl}/api/bot/stop`, {
        method: 'POST',
        headers: bridgeHeaders(false),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        const msg = (data && data.error) || `HTTP ${res.status}`;
        addLog('ERROR', `Gagal menghentikan Bot 24/7: ${msg}`);
        toast(`Gagal stop Bot 24/7: ${msg}`, 'error');
        return;
      }
      serverBotState = data;
      updateNavLiveDot();
      addLog('INFO', 'Bot Server 24/7 dihentikan.');
      toast('Bot Server 24/7 dihentikan.', 'info');
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      addLog('ERROR', `Gagal menghubungi Bridge saat stop Bot 24/7: ${msg}`);
      toast(`Gagal stop Bot 24/7: ${msg}`, 'error');
    } finally {
      serverBotBusy = false;
      if (isTabActive) renderServerBot();
    }
  }

  function toggleServerBot() {
    if (execMode !== 'LIVE') {
      toast('Hubungkan Bitget Bridge terlebih dahulu.', 'info');
      openApiDialog();
      return;
    }
    if (serverBotSupported === false) {
      syncServerBotStatus(true);
      toast('Update bridge_bitget.py di Termux/VPS untuk memakai Bot 24/7.', 'error');
      return;
    }
    if (serverBotState && serverBotState.running) {
      stopServerBot();
      return;
    }
    const orderAmt = Number(pState.orderAmountUsdt) || 2;
    const lev = marketType === 'SPOT' ? 1 : (Number(pState.leverage) || 1);
    const slPct = Number(pState.stopLossPct) || 1.5;
    const tpPct = Number(pState.takeProfitPct) || 3.0;
    const dll = Number(pState.dailyLossLimitUsdt) || 1.0;
    const desc = `Bot Python akan berjalan 24/7 di Termux/VPS meski browser ditutup: ${pState.selectedPair.label} (${pState.timeframe}, ${marketType}), Order $${orderAmt}${marketType === 'USDT-FUTURES' ? ` lev ${lev}x` : ''}, SL ${slPct}%, TP ${tpPct}% (% harga dari entry — preset TP/SL server Bitget untuk Futures), Max Loss/Hari $${dll}. Order memakai uang asli sesuai batas server. Lanjutkan?`;
    const h = host();
    if (h && typeof h.openConfirm === 'function') {
      h.openConfirm('Aktifkan Bot Server 24/7 (REAL)?', desc, () => {
        startServerBot();
      });
      return;
    }
    startServerBot();
  }

  async function sendOrderToBridge(payloadObj) {
    if (execMode !== 'LIVE' || !isValidHttpUrl(bridgeUrl) || !bridgeToken.trim()) {
      return { ok: false, error: 'Bridge belum terhubung (cek URL & Auth Token).' };
    }
    try {
      const baseUrl = bridgeUrl.trim().replace(/\/$/, '');
      const res = await fetch(`${baseUrl}/api/order`, {
        method: 'POST',
        headers: bridgeHeaders(true),
        body: JSON.stringify(Object.assign({ market: marketType }, payloadObj)),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        if (data && data.outcomeUnknown) {
          const msg = `STATUS ORDER TIDAK PASTI (${data.clientOid || '-'}): ${data.error || 'timeout'}. JANGAN kirim ulang otomatis; cek langsung di Bitget.`;
          addLog('ERROR', msg);
          toast('Status order tidak pasti! Cek Bitget sebelum retry.', 'error');
        } else {
          const msg = (data && data.error) || `HTTP ${res.status}`;
          addLog('ERROR', `Bridge menolak order: ${msg}`);
          toast(`Order gagal: ${msg}`, 'error');
        }
        return { ok: false, error: data && data.error, outcomeUnknown: Boolean(data && data.outcomeUnknown) };
      }
      addLog('ORDER', data.message || 'Order berhasil dikirim ke Bitget.');
      toast(data.dry_run ? 'DRY RUN order sukses (cek Log AI)' : 'Order terkirim ke Bitget!');
      await syncWalletFromBridge();
      return { ok: true, data };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      addLog('ERROR', `Gagal menghubungi Bridge saat kirim order (${msg}). Cek posisi di Bitget sebelum mengulang!`);
      toast('Koneksi Bridge putus saat kirim order. Cek Bitget!', 'error');
      return { ok: false, error: msg, outcomeUnknown: true };
    }
  }

  // --- EXECUTION ENGINE ---
  async function executeOrderNow(side, reason) {
    if (!(livePrice > 0)) {
      addLog('WARN', 'Harga live belum tersedia. Tunggu beberapa detik.');
      return;
    }
    const orderAmt = Number(pState.orderAmountUsdt) || 100;
    const lev = marketType === 'SPOT' ? 1 : (Number(pState.leverage) || 1);
    const fee = Number(pState.feePct) || 0;
    const entryFee = orderAmt * lev * (fee / 100);
    const totalRequired = orderAmt + entryFee;

    if (execMode === 'LIVE') {
      const pair = pState.selectedPair;
      addLog('INFO', `Mengirim order REAL ${side} ${pair.label} ($${orderAmt}${marketType === 'USDT-FUTURES' ? `, ${lev}x` : ', SPOT'}) ke Bridge...`);
      const res = await sendOrderToBridge({
        exchange: 'bitget',
        symbol: pair.symbol,
        side,
        action: 'open',
        amount_usdt: orderAmt,
        leverage: lev,
        sl_pct: Number(pState.stopLossPct) || 0,
        tp_pct: Number(pState.takeProfitPct) || 0,
        type: 'MARKET',
      });
      if (res.ok) {
        const lastBarTime = candles.length > 0 ? candles[candles.length - 1].time : null;
        if (lastBarTime !== null) {
          signals = [...signals.slice(-15), { time: lastBarTime, side, price: livePrice }];
        }
        if (isTabActive) renderChart();
      }
      return;
    }

    if (pState.balance < totalRequired) {
      addLog('WARN', `Saldo Paper tidak cukup (butuh $${totalRequired.toFixed(2)} incl. fee).`);
      toast('Saldo Paper tidak cukup untuk membuka posisi.', 'error');
      return;
    }

    const newPos = {
      id: Date.now() + Math.floor(Math.random() * 1000),
      symbol: pState.selectedPair.label,
      rawSymbol: pState.selectedPair.symbol,
      side,
      entryPrice: livePrice,
      amountUsdt: orderAmt,
      leverage: Number(pState.leverage) || 1,
      entryFee,
      size: (orderAmt * (Number(pState.leverage) || 1)) / livePrice,
      precision: pState.selectedPair.precision || getPrecisionForPrice(livePrice),
      time: new Date().toLocaleTimeString('id-ID'),
    };

    pState.positions = [newPos, ...pState.positions].slice(0, 50);
    pState.balance = Math.max(0, pState.balance - totalRequired);
    priceMap[newPos.rawSymbol] = livePrice;

    const lastBarTime = candles.length > 0 ? candles[candles.length - 1].time : null;
    if (lastBarTime !== null) {
      signals = [...signals.slice(-15), { time: lastBarTime, side, price: livePrice }];
    }

    const prec = pState.selectedPair.precision || getPrecisionForPrice(livePrice);
    addLog(
      side === 'BUY' ? 'BUY' : 'SELL',
      `${side} ${pState.selectedPair.label} @ $${livePrice.toFixed(prec)} (Fee $${entryFee.toFixed(2)}) — ${reason}`
    );
    persistState();
    updateNavLiveDot();
    if (isTabActive) {
      renderStats();
      renderChart();
      renderRightTabs();
      renderRightPanel();
      renderMobileTabs();
    }
  }

  function executeOrder(side, reason, skipConfirm) {
    if (execMode === 'LIVE' && !skipConfirm) {
      const h = host();
      const orderAmt = Number(pState.orderAmountUsdt) || 100;
      const lev = marketType === 'SPOT' ? 1 : (Number(pState.leverage) || 1);
      const desc = `Kamu akan mengirim order UANG ASLI ke Bitget (${marketType}): ${side} ${pState.selectedPair.label} senilai $${orderAmt}${marketType === 'USDT-FUTURES' ? ` dengan leverage ${lev}x` : ''}. Lanjutkan?`;
      if (h && typeof h.openConfirm === 'function') {
        h.openConfirm(`Konfirmasi Order REAL ${side}`, desc, () => {
          executeOrderNow(side, reason);
        });
        return;
      }
    }
    executeOrderNow(side, reason);
  }

  async function closePositionNow(posId) {
    const idx = pState.positions.findIndex((p) => String(p.id) === String(posId));
    if (idx === -1) return;
    const target = pState.positions[idx];

    if (execMode === 'LIVE') {
      const key = String(target.id);
      if (closingPosIds.has(key)) return;
      closingPosIds.add(key);
      try {
        addLog('INFO', `Menutup posisi REAL ${target.symbol} (${target.holdSide || target.side}) di Bitget...`);
        await sendOrderToBridge({
          exchange: 'bitget',
          symbol: target.rawSymbol,
          side: target.side === 'BUY' ? 'SELL' : 'BUY',
          action: 'close',
          hold_side: target.holdSide,
          amount_usdt: target.amountUsdt,
          leverage: target.leverage || 1,
          type: 'MARKET',
          market: target.market || marketType,
        });
      } finally {
        closingPosIds.delete(key);
      }
      return;
    }

    const exitPrice = getMarkPrice(target);
    const calc = calcNetTrade({
      side: target.side,
      entryPrice: Number(target.entryPrice) || 0,
      exitPrice,
      amountUsdt: Number(target.amountUsdt) || 0,
      leverage: Number(target.leverage) || 1,
      feePct: pState.feePct,
      slippagePct: pState.slippagePct,
      fundingPct: pState.fundingPct,
    });

    pState.positions = pState.positions.filter((p) => String(p.id) !== String(posId));

    const credit =
      (Number(target.amountUsdt) || 0) +
      calc.grossPnl -
      calc.exitFee -
      calc.slippageCost -
      calc.fundingCost;
    pState.balance = Math.max(0, pState.balance + credit);

    pState.tradeHistory = [
      {
        id: 'trd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        symbol: target.symbol,
        rawSymbol: target.rawSymbol,
        side: target.side,
        entry: Number(target.entryPrice) || 0,
        exit: exitPrice,
        grossPnl: calc.grossPnl,
        totalCosts: calc.totalCosts,
        netPnl: calc.netPnl,
        time: new Date().toLocaleTimeString('id-ID'),
        date: new Date().toISOString().slice(0, 10),
      },
      ...pState.tradeHistory.slice(0, 49),
    ];

    addLog(
      'INFO',
      `Tutup ${target.side} ${target.symbol} | Gross: ${formatSignedUsd(calc.grossPnl)} | Cost: -$${calc.totalCosts.toFixed(2)} | Net: ${formatSignedUsd(calc.netPnl)}`
    );
    persistState();
    checkDailyLossGuard();
    updateNavLiveDot();
    if (isTabActive) {
      renderStats();
      renderChart();
      renderRightTabs();
      renderRightPanel();
      renderMobileTabs();
    }
  }

  function closePosition(posId, skipConfirm) {
    if (execMode === 'LIVE' && !skipConfirm) {
      const target = pState.positions.find((p) => String(p.id) === String(posId));
      const h = host();
      if (target && h && typeof h.openConfirm === 'function') {
        h.openConfirm(
          `Tutup Posisi REAL ${target.symbol}?`,
          `Posisi ${target.side} ${target.symbol} (${target.holdSide || marketType}) akan ditutup dengan MARKET order di akun Bitget asli.`,
          () => {
            closePositionNow(posId);
          }
        );
        return;
      }
    }
    closePositionNow(posId);
  }

  function closeAllPositions() {
    const ids = pState.positions.map((p) => p.id);
    if (ids.length === 0) return;
    if (execMode === 'LIVE') {
      const h = host();
      if (h && typeof h.openConfirm === 'function') {
        h.openConfirm(
          'Emergency Close All (REAL)?',
          `Semua ${ids.length} posisi terbuka di Bitget akan langsung ditutup dengan MARKET order. Lanjutkan?`,
          () => {
            ids.forEach((id) => closePositionNow(id));
          }
        );
        return;
      }
    }
    ids.forEach((id) => closePositionNow(id));
  }

  function checkAutoSlTp() {
    if (slTpBusy || pState.positions.length === 0) return;
    if (execMode === 'LIVE' && !agentActive) return; // In LIVE mode, auto SL/TP runs only when AI Agent is explicitly active
    slTpBusy = true;
    try {
      const snapshot = pState.positions.slice();
      snapshot.forEach((pos) => {
        const entry = Number(pos.entryPrice) || 0;
        if (entry <= 0) return;
        const mark = getMarkPrice(pos);
        const pct =
          pos.side === 'BUY'
            ? ((mark - entry) / entry) * 100
            : ((entry - mark) / entry) * 100;
        if (pct <= -Math.abs(pState.stopLossPct) || pct >= Math.abs(pState.takeProfitPct)) {
          addLog(
            pct >= Math.abs(pState.takeProfitPct) ? 'BUY' : 'WARN',
            `${pct >= Math.abs(pState.takeProfitPct) ? 'Take Profit' : 'Stop Loss'} terpicu (${pct.toFixed(2)}%) pada ${pos.symbol}.`
          );
          closePosition(pos.id, true);
        }
      });
    } finally {
      slTpBusy = false;
    }
  }

  function checkDailyLossGuard() {
    const realized = getRealizedNetPnl();
    if (agentActive && realized <= -Math.abs(pState.dailyLossLimitUsdt)) {
      stopAgentLoop();
      addLog(
        'ERROR',
        `Daily Loss Limit (-$${pState.dailyLossLimitUsdt}) tercapai. AI Agent dihentikan otomatis.`
      );
      toast('Daily Loss Limit tercapai. AI Agent dihentikan.', 'error');
    }
  }

  // --- AI AGENT LOOP ---
  function startAgentLoop() {
    if (agentTimer) return;
    agentActive = true;
    updateNavLiveDot();
    ensureMarketStarted();
    addLog('INFO', `AI Agent diaktifkan (Mesin: ${pState.aiEngine === 'GROQ' ? 'Groq LLM' : 'Quant EMA/RSI'}).`);
    if (isTabActive) renderHeaderStatus();

    agentTimer = setInterval(async () => {
      if (!agentActive || candles.length < 25) return;
      const now = Date.now();
      if (now - lastSignalTime < 15000) return;

      if (pState.autoPickScreener && pState.positions.length === 0) {
        const candidates = [...screener.topGainers, ...screener.topLosers].filter(
          (c) => c.setup !== 'WATCH_ONLY'
        );
        if (candidates.length > 0 && candidates[0].symbol !== pState.selectedPair.symbol) {
          const picked = candidates[0];
          switchPair({
            symbol: picked.symbol,
            label: `${picked.symbol.replace('USDT', '')}/USDT`,
            base: picked.symbol.replace('USDT', ''),
            defaultPrice: picked.price,
            precision: getPrecisionForPrice(picked.price),
          });
          addLog(
            'INFO',
            `Screener Auto-Pick: pindah ke ${picked.symbol} (${picked.setup}, ${picked.changePct.toFixed(1)}%).`
          );
          return;
        }
      }

      const { ema9, ema21, rsi14 } = getDerivedIndicators();
      const latestEma9 = ema9[ema9.length - 1];
      const latestEma21 = ema21[ema21.length - 1];

      if (pState.aiEngine === 'GROQ' && groqApiKey.trim()) {
        try {
          const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${groqApiKey.trim()}`,
            },
            body: JSON.stringify({
              model: 'llama-3.1-8b-instant',
              messages: [
                {
                  role: 'user',
                  content: `Pair: ${pState.selectedPair.label}, Harga: ${livePrice.toFixed(2)}, RSI14: ${rsi14.toFixed(1)}, EMA9: ${latestEma9.toFixed(2)}, EMA21: ${latestEma21.toFixed(2)}. Balas singkat satu kata di awal: BUY, SELL, atau HOLD lalu alasan maks 10 kata.`,
                },
              ],
            }),
          });
          const data = await res.json();
          const reply =
            (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) ||
            'HOLD';
          lastSignalTime = now;
          const upper = String(reply).trim().toUpperCase();
          if (upper.startsWith('BUY')) executeOrder('BUY', `Groq AI: ${reply}`, true);
          else if (upper.startsWith('SELL')) executeOrder('SELL', `Groq AI: ${reply}`, true);
          else addLog('INFO', `Groq AI: ${reply}`);
        } catch {
          addLog('ERROR', 'Gagal menghubungi Groq API.');
        }
      } else {
        if (latestEma9 > latestEma21 && rsi14 < 65) {
          lastSignalTime = now;
          executeOrder('BUY', `Quant AI (EMA9 > EMA21, RSI ${rsi14.toFixed(1)})`, true);
        } else if (latestEma9 < latestEma21 && rsi14 > 35) {
          lastSignalTime = now;
          executeOrder('SELL', `Quant AI (EMA9 < EMA21, RSI ${rsi14.toFixed(1)})`, true);
        }
      }
    }, 8000);
  }

  function stopAgentLoop() {
    agentActive = false;
    if (agentTimer) {
      clearInterval(agentTimer);
      agentTimer = null;
    }
    updateNavLiveDot();
    if (isTabActive) renderHeaderStatus();
  }

  function toggleAgent() {
    if (agentActive) {
      stopAgentLoop();
      addLog('INFO', 'AI Agent dihentikan oleh pengguna.');
    } else {
      if (execMode === 'LIVE') {
        const h = host();
        const desc = `AI Agent akan mengirim order UANG ASLI otomatis ke Bitget (${marketType}) senilai $${pState.orderAmountUsdt} per sinyal (batas server MAX_ORDER_USDT & MAX_LEVERAGE tetap berlaku). Lanjutkan?`;
        if (h && typeof h.openConfirm === 'function') {
          h.openConfirm('Aktifkan AI Agent (REAL TRADING)?', desc, () => {
            startAgentLoop();
          });
          return;
        }
      }
      checkDailyLossGuard();
      if (getRealizedNetPnl() <= -Math.abs(pState.dailyLossLimitUsdt)) {
        toast('Realized Net PnL telah mencapai Daily Loss Limit. Naikkan limit atau reset paper.', 'error');
        return;
      }
      startAgentLoop();
    }
  }

  function switchPair(pairObj) {
    if (!pairObj || !pairObj.symbol) return;
    pState.selectedPair = {
      symbol: String(pairObj.symbol).toUpperCase(),
      label: String(pairObj.label || pairObj.symbol.replace('USDT', '') + '/USDT'),
      base: String(pairObj.base || pairObj.symbol.replace('USDT', '')),
      defaultPrice: Number(pairObj.defaultPrice) > 0 ? Number(pairObj.defaultPrice) : 0,
      precision: Number.isInteger(pairObj.precision) ? pairObj.precision : getPrecisionForPrice(pairObj.defaultPrice),
    };
    livePrice = Number(priceMap[pState.selectedPair.symbol]) > 0 ? Number(priceMap[pState.selectedPair.symbol]) : 0;
    signals = [];
    persistState();
    loadMarketFeed();
  }

  function switchTimeframe(tf) {
    if (!TIMEFRAMES.includes(tf)) return;
    pState.timeframe = tf;
    signals = [];
    persistState();
    loadMarketFeed();
  }

  function handleResetPaper() {
    const h = host();
    const doReset = () => {
      stopAgentLoop();
      pState.balance = 1000;
      pState.positions = [];
      pState.tradeHistory = [];
      signals = [];
      persistState();
      addLog('INFO', 'Akun Paper Trading di-reset ke saldo awal $1,000.00.');
      toast('Saldo Paper di-reset ke $1,000.00');
      renderAllTrading();
      syncInputsFromState(true);
    };

    if (h && typeof h.openConfirm === 'function') {
      h.openConfirm(
        'Reset Paper Trading?',
        'Saldo Paper akan dikembalikan ke $1,000.00, serta semua posisi terbuka & riwayat simulasi akan dikosongkan. Data Keuangan LifeOS tidak terpengaruh.',
        doReset
      );
    } else {
      doReset();
    }
  }

  // --- UI RENDERERS ---
  function updateNavLiveDot() {
    const dot = document.getElementById('navTradingLiveDot');
    const serverRunning = Boolean(serverBotState && serverBotState.running);
    if (dot) dot.classList.toggle('hidden', !agentActive && !serverRunning);
  }

  function renderServerBot() {
    const badge = document.getElementById('trServerBotBadge');
    const meta = document.getElementById('trServerBotMeta');
    const toggleBtn = document.getElementById('trServerBotToggleBtn');
    const refreshBtn = document.getElementById('trServerBotRefreshBtn');
    const warnEl = document.getElementById('trServerBotWarning');
    const logsEl = document.getElementById('trServerBotLogs');
    if (!badge && !meta && !toggleBtn && !warnEl && !logsEl) return;

    const isLive = execMode === 'LIVE';
    const running = Boolean(isLive && serverBotState && serverBotState.running);
    const cfg = serverBotState && serverBotState.config ? serverBotState.config : null;
    const st = serverBotState && serverBotState.state ? serverBotState.state : null;
    const botLogs = serverBotState && Array.isArray(serverBotState.logs) ? serverBotState.logs : [];

    if (badge) {
      if (!isLive) {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-slate-500/15 text-slate-300 border border-white/10 whitespace-nowrap';
        badge.textContent = '● BUTUH BRIDGE';
      } else if (serverBotSupported === false) {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 whitespace-nowrap';
        badge.textContent = '● PERLU UPDATE';
      } else if (running) {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 whitespace-nowrap';
        badge.textContent = '● AKTIF 24/7';
      } else {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/30 whitespace-nowrap';
        badge.textContent = '● MATI';
      }
    }

    if (toggleBtn) {
      toggleBtn.disabled = Boolean(serverBotBusy);
      if (!isLive) {
        toggleBtn.className = 'px-3.5 py-2 rounded-xl text-xs font-bold transition bg-white/10 hover:bg-white/20 text-white border border-white/10';
        toggleBtn.textContent = 'Hubungkan Bridge';
      } else if (running) {
        toggleBtn.className = 'px-3.5 py-2 rounded-xl text-xs font-bold transition bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-60';
        toggleBtn.textContent = serverBotBusy ? 'Memproses...' : 'Stop Bot 24/7';
      } else {
        toggleBtn.className = 'px-3.5 py-2 rounded-xl text-xs font-bold transition bg-cyan-500 hover:bg-cyan-400 text-slate-950 disabled:opacity-60';
        toggleBtn.textContent = serverBotBusy ? 'Memproses...' : 'Start Bot 24/7';
      }
    }

    if (refreshBtn) {
      refreshBtn.classList.toggle('hidden', !isLive);
      refreshBtn.disabled = Boolean(serverBotBusy);
    }

    if (meta) {
      if (!isLive) {
        meta.innerHTML = 'Berjalan mandiri di Python <code class="text-cyan-300">bridge_bitget.py</code> meski browser ditutup. Hubungkan Bitget Bridge terlebih dahulu.';
      } else if (serverBotSupported === false) {
        meta.innerHTML = 'Versi <code class="text-amber-200">bridge_bitget.py</code> di Termux/VPS belum mendukung Bot 24/7. Unduh ulang file terbaru lalu restart.';
      } else if (cfg && st) {
        const pnlVal = Number(st.estimated_day_pnl) || 0;
        const pnlCls = pnlVal >= 0 ? 'text-emerald-300' : 'text-rose-300';
        const priceTxt = Number(st.last_price) > 0 ? `$${formatUsd(st.last_price, getPrecisionForPrice(st.last_price))}` : '—';
        const rsiTxt = Number.isFinite(Number(st.last_rsi14)) ? Number(st.last_rsi14).toFixed(1) : '—';
        const modeTag = serverBotState.dry_run ? ' • DRY RUN' : serverBotState.paper_trading ? ' • DEMO' : '';
        const stObj = getActiveTradeStats();
        const wrLine = stObj.total_trades > 0
          ? ` • Trade: <span class="text-white font-semibold tabular-nums">${esc(stObj.total_trades)}</span> (WR <span class="font-semibold tabular-nums">${esc(Number(stObj.win_rate).toFixed(1))}%</span> | <span class="text-emerald-300 font-semibold">${esc(stObj.wins)}W</span>/<span class="text-rose-300 font-semibold">${esc(stObj.losses)}L</span>)`
          : '';
        meta.innerHTML = `${esc(cfg.symbol)} (${esc(cfg.timeframe)}, ${esc(cfg.market)}${esc(modeTag)}) • $${esc(cfg.amount_usdt)} ${esc(cfg.leverage)}x • SL ${esc(cfg.sl_pct)}% / TP ${esc(cfg.tp_pct)}% • Harga: <span class="text-cyan-300 tabular-nums">${esc(priceTxt)}</span> • Sinyal: <span class="font-semibold text-white">${esc(st.last_signal || 'HOLD')}</span> (RSI ${esc(rsiTxt)}) • Est. PnL Hari Ini: <span class="${pnlCls} font-semibold tabular-nums">${esc(formatSignedUsd(pnlVal))}</span>${wrLine}${st.last_tick_at ? ` • Tick ${esc(st.last_tick_at)}` : ''}`;
      } else {
        meta.innerHTML = 'Berjalan mandiri di Python <code class="text-cyan-300">bridge_bitget.py</code> meski browser ditutup. Futures memakai preset TP/SL di server Bitget.';
      }
    }

    if (warnEl) {
      let warnMsg = '';
      if (isLive && running && agentActive) {
        warnMsg = 'Peringatan: AI Browser (Start AI) dan Bot Server 24/7 sama-sama aktif! Matikan salah satu agar tidak mengirim double order.';
      } else if (isLive && st && st.stop_reason === 'OUTCOME_UNKNOWN') {
        warnMsg = 'Bot dihentikan otomatis karena status order tidak pasti (timeout). Cek posisi di Bitget sebelum mengaktifkan ulang!';
      } else if (isLive && st && st.stop_reason === 'DAILY_LOSS_LIMIT') {
        warnMsg = 'Bot dihentikan otomatis karena batas Max Loss/Hari tercapai.';
      }
      warnEl.classList.toggle('hidden', !warnMsg);
      warnEl.textContent = warnMsg;
    }

    if (logsEl) {
      if (!isLive || botLogs.length === 0) {
        logsEl.classList.add('hidden');
        logsEl.innerHTML = '';
      } else {
        logsEl.classList.remove('hidden');
        logsEl.innerHTML = botLogs
          .slice(0, 12)
          .map((l) => {
            let cls = 'text-cyan-400 font-bold';
            if (l.type === 'BUY') cls = 'text-emerald-400 font-bold';
            else if (l.type === 'SELL' || l.type === 'ERROR') cls = 'text-rose-400 font-bold';
            else if (l.type === 'WARN') cls = 'text-amber-400 font-bold';
            return `<div class="border-b border-white/5 pb-1 leading-relaxed"><span class="text-slate-500 tabular-nums">[${esc(l.time)}]</span> <span class="${cls}">${esc(l.type)}</span> <span class="text-slate-300 font-sans">${esc(l.text)}</span></div>`;
          })
          .join('');
      }
    }
  }

  function renderHeaderStatus() {
    const badge = document.getElementById('trFeedBadge');
    if (badge) {
      if (feedMode === 'LIVE') {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 whitespace-nowrap';
        badge.textContent = '● BITGET LIVE';
      } else if (feedMode === 'CONNECTING') {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-sky-500/15 text-sky-300 border border-sky-500/30 whitespace-nowrap';
        badge.textContent = '● CONNECTING';
      } else if (feedMode === 'RECONNECTING') {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 whitespace-nowrap';
        badge.textContent = '● RECONNECTING';
      } else if (feedMode === 'DISCONNECTED') {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/30 whitespace-nowrap';
        badge.textContent = '● BITGET OFFLINE';
      } else {
        badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-slate-500/15 text-slate-300 border border-white/10 whitespace-nowrap';
        badge.textContent = '● STANDBY';
      }
    }

    const subtitle = document.getElementById('trPairSubtitle');
    if (subtitle) {
      const { rsi14 } = getDerivedIndicators();
      subtitle.innerHTML = `${esc(pState.selectedPair.label)} • RSI(14): <span class="text-cyan-300 font-semibold tabular-nums">${rsi14.toFixed(1)}</span> • Fee: <span class="text-amber-300 font-semibold tabular-nums">${esc(pState.feePct)}%</span>`;
    }

    const apiBtn = document.getElementById('trApiBtn');
    const apiBtnLabel = document.getElementById('trApiBtnLabel');
    if (apiBtn && apiBtnLabel) {
      const isLiveEx = exchangeStatus === 'BITGET_LIVE';
      apiBtn.className = isLiveEx
        ? 'px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 border transition bg-emerald-500/15 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/25'
        : 'px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 border transition bg-white/5 border-white/10 text-slate-200 hover:bg-white/10';
      const suffix = bridgeCaps && bridgeCaps.dryRun ? ' • DRY' : bridgeCaps && bridgeCaps.paperTrading ? ' • DEMO' : '';
      apiBtnLabel.textContent = isLiveEx
        ? `Bitget Live (${marketType === 'SPOT' ? 'SPOT' : 'FUT'}${suffix})`
        : 'Exchange API (Paper)';
    }

    const agentBtn = document.getElementById('trAgentToggleBtn');
    const agentBtnLabel = document.getElementById('trAgentToggleLabel');
    if (agentBtn && agentBtnLabel) {
      agentBtn.className = agentActive
        ? 'px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition bg-rose-600 hover:bg-rose-500 text-white'
        : 'px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition bg-violet-600 hover:bg-violet-500 text-white glow-purple';
      agentBtnLabel.textContent = agentActive ? 'Stop AI' : 'Start AI';
    }
    renderServerBot();
  }

  function renderStats() {
    const prec = pState.selectedPair.precision || getPrecisionForPrice(livePrice);
    const displayedBalance =
      execMode === 'LIVE' && exchangeBalance !== null ? exchangeBalance : pState.balance;
    const unrealized = getTotalUnrealizedNetPnl();
    const realized = getRealizedNetPnl();

    const elPriceLbl = document.getElementById('trKpiPriceLabel');
    const elPrice = document.getElementById('trKpiLivePrice');
    const elPriceIdr = document.getElementById('trKpiLivePriceIdr');
    if (elPriceLbl) elPriceLbl.textContent = `Harga Live (${pState.selectedPair.base})`;
    if (elPrice) elPrice.textContent = livePrice > 0 ? `$${formatUsd(livePrice, prec)}` : '—';
    if (elPriceIdr) elPriceIdr.textContent = livePrice > 0 ? formatIdrApprox(livePrice) : 'Menunggu harga Bitget...';

    const elBalLbl = document.getElementById('trKpiBalanceLabel');
    const elBal = document.getElementById('trKpiBalance');
    const elBalIdr = document.getElementById('trKpiBalanceIdr');
    if (elBalLbl) {
      elBalLbl.textContent =
        execMode === 'LIVE' && exchangeBalance !== null ? 'Wallet Sync (Bridge)' : 'Saldo Paper (Net)';
    }
    if (elBal) elBal.textContent = `$${formatUsd(displayedBalance, 2)}`;
    if (elBalIdr) elBalIdr.textContent = formatIdrApprox(displayedBalance);

    const elUnr = document.getElementById('trKpiUnrealized');
    const elUnrIdr = document.getElementById('trKpiUnrealizedIdr');
    if (elUnr) {
      elUnr.className = unrealized >= 0
        ? 'text-lg sm:text-xl font-extrabold tabular-nums text-emerald-400'
        : 'text-lg sm:text-xl font-extrabold tabular-nums text-rose-400';
      elUnr.textContent = formatSignedUsd(unrealized);
    }
    if (elUnrIdr) elUnrIdr.textContent = formatIdrSignedApprox(unrealized);

    const elRealLbl = document.getElementById('trKpiRealizedLabel');
    const elReal = document.getElementById('trKpiRealized');
    const elRealIdr = document.getElementById('trKpiRealizedIdr');
    if (elRealLbl) {
      if (execMode === 'LIVE' && liveTradeStats && liveTradeStats.source === 'bitget_futures_history') {
        elRealLbl.textContent = 'Realized Net PnL (Bitget 30H)';
      } else if (execMode === 'LIVE' && liveTradeStats && liveTradeStats.source === 'spot_bot') {
        elRealLbl.textContent = 'Realized Net PnL (Spot Bot)';
      } else if (execMode === 'LIVE') {
        elRealLbl.textContent = 'Realized Net PnL (Bitget)';
      } else {
        elRealLbl.textContent = 'Realized Net PnL (Paper)';
      }
    }
    if (elReal) {
      elReal.className = realized >= 0
        ? 'text-lg sm:text-xl font-extrabold tabular-nums text-emerald-400'
        : 'text-lg sm:text-xl font-extrabold tabular-nums text-rose-400';
      elReal.textContent = formatSignedUsd(realized);
    }
    if (elRealIdr) elRealIdr.textContent = formatIdrSignedApprox(realized);

    // Total Trade, Win Rate (WR), Win, Lose
    const tStats = getActiveTradeStats();
    const totalTrades = Number(tStats.total_trades) || 0;
    const wins = Number(tStats.wins) || 0;
    const losses = Number(tStats.losses) || 0;
    const winRate = Number(tStats.win_rate) || 0;

    const elSrc = document.getElementById('trStatSourceBadge');
    if (elSrc) {
      if (execMode === 'LIVE') {
        if (tStats.source === 'bitget_futures_history') {
          elSrc.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 whitespace-nowrap';
          elSrc.textContent = 'BITGET 30H';
        } else if (tStats.source === 'spot_bot') {
          elSrc.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 whitespace-nowrap';
          elSrc.textContent = 'SPOT BOT';
        } else {
          elSrc.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 whitespace-nowrap';
          elSrc.textContent = 'UPDATE BRIDGE';
        }
      } else {
        elSrc.className = 'text-[10px] px-2 py-0.5 rounded-full font-semibold bg-slate-500/15 text-slate-300 border border-white/10 whitespace-nowrap';
        elSrc.textContent = 'PAPER';
      }
    }

    const elTotal = document.getElementById('trStatTotalTrades');
    const elWr = document.getElementById('trStatWinRate');
    const elWins = document.getElementById('trStatWins');
    const elLosses = document.getElementById('trStatLosses');
    if (elTotal) elTotal.textContent = String(totalTrades);
    if (elWr) {
      elWr.textContent = `${winRate.toFixed(1)}%`;
      if (totalTrades === 0) {
        elWr.className = 'text-lg font-extrabold tabular-nums text-slate-200 mt-0.5';
      } else if (winRate >= 50) {
        elWr.className = 'text-lg font-extrabold tabular-nums text-emerald-400 mt-0.5';
      } else {
        elWr.className = 'text-lg font-extrabold tabular-nums text-rose-400 mt-0.5';
      }
    }
    if (elWins) elWins.textContent = String(wins);
    if (elLosses) elLosses.textContent = String(losses);

    const buyBtn = document.getElementById('trBuyBtn');
    const sellBtn = document.getElementById('trSellBtn');
    if (buyBtn) buyBtn.textContent = `BUY $${pState.orderAmountUsdt}`;
    if (sellBtn) sellBtn.textContent = `SELL $${pState.orderAmountUsdt}`;
  }

  function renderPairAndTfButtons() {
    const pairWrap = document.getElementById('trPairButtons');
    if (pairWrap) {
      const list = PAIRS.slice();
      if (!list.some((p) => p.symbol === pState.selectedPair.symbol)) {
        list.push(pState.selectedPair);
      }
      pairWrap.innerHTML = list
        .map((pair) => {
          const active = pState.selectedPair.symbol === pair.symbol;
          const cls = active
            ? 'px-2.5 py-1.5 rounded-lg text-xs font-bold bg-cyan-500 text-slate-950 transition'
            : 'px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white/5 text-slate-300 hover:bg-white/10 border border-white/10 transition';
          return `<button type="button" data-pair-symbol="${esc(pair.symbol)}" class="${cls}">${esc(pair.label)}</button>`;
        })
        .join('');
    }

    const tfWrap = document.getElementById('trTimeframeButtons');
    if (tfWrap) {
      tfWrap.innerHTML = TIMEFRAMES.map((tf) => {
        const active = pState.timeframe === tf;
        const cls = active
          ? 'px-2.5 py-1 rounded-lg text-[11px] font-bold bg-violet-600 text-white transition'
          : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white/5 text-slate-400 hover:bg-white/10 border border-white/10 transition';
        return `<button type="button" data-tf="${esc(tf)}" class="${cls}">${esc(tf)}</button>`;
      }).join('');
    }
  }

  function renderChart() {
    const container = document.getElementById('trPriceChartContainer');
    if (!container) return;

    if (!candles || candles.length < 2) {
      const msg =
        feedMode === 'RECONNECTING' || feedMode === 'DISCONNECTED'
          ? 'Koneksi Bitget terputus. Menyambungkan ulang (tanpa simulasi)...'
          : 'Memuat data grafik Bitget...';
      container.innerHTML =
        `<div class="h-[240px] sm:h-[270px] flex items-center justify-center text-slate-400 text-sm text-center px-4">${esc(msg)}</div>`;
      return;
    }

    const { closes, ema9, ema21 } = getDerivedIndicators();
    const precision = pState.selectedPair.precision || getPrecisionForPrice(livePrice);
    const width = 760;
    const height = 270;
    const pad = { top: 18, right: 72, bottom: 26, left: 10 };

    const lows = candles.map((c) => c.low);
    const highs = candles.map((c) => c.high);
    const minPrice = Math.min(...lows) * 0.999;
    const maxPrice = Math.max(...highs) * 1.001;
    const range = Math.max(maxPrice - minPrice, 0.0001);

    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;

    const xOf = (i) => pad.left + (i / (candles.length - 1)) * innerW;
    const yOf = (price) => pad.top + ((maxPrice - price) / range) * innerH;

    const linePath = (arr) =>
      arr
        .map((val, i) => `${i === 0 ? 'M' : 'L'} ${xOf(i).toFixed(1)} ${yOf(val).toFixed(1)}`)
        .join(' ');

    const areaPath = `${linePath(closes)} L ${xOf(closes.length - 1).toFixed(1)} ${(pad.top + innerH).toFixed(1)} L ${pad.left} ${(pad.top + innerH).toFixed(1)} Z`;

    const gridLevels = [0, 0.25, 0.5, 0.75, 1];
    const lastClose = closes[closes.length - 1];
    const lastY = yOf(lastClose);

    const gridMarkup = gridLevels
      .map((lvl) => {
        const val = maxPrice - lvl * range;
        const y = pad.top + lvl * innerH;
        return `<g>
          <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-dasharray="3 4" />
          <text x="${width - pad.right + 6}" y="${(y + 4).toFixed(1)}" fill="#64748b" font-size="10" font-family="monospace">${val.toFixed(precision)}</text>
        </g>`;
      })
      .join('');

    const signalMarkup = signals
      .map((sig) => {
        const idx = candles.findIndex((c) => c.time === sig.time);
        if (idx === -1) return '';
        const cx = xOf(idx);
        const cy = yOf(sig.price);
        const isBuy = sig.side === 'BUY';
        const dotColor = isBuy ? '#10b981' : '#f43f5e';
        const textColor = isBuy ? '#34d399' : '#fb7185';
        const ty = isBuy ? Math.min(height - 8, cy + 16) : Math.max(12, cy - 10);
        return `<g>
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="${dotColor}" stroke="#0f172a" stroke-width="1.5" />
          <text x="${cx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle" fill="${textColor}" font-size="9" font-weight="bold">${esc(sig.side)}</text>
        </g>`;
      })
      .join('');

    const pillY = Math.max(pad.top - 8, Math.min(height - pad.bottom - 8, lastY - 9));
    const ariaLabel = `Grafik harga ${pState.selectedPair.label} timeframe ${pState.timeframe}, harga terakhir ${lastClose.toFixed(precision)} USDT`;

    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(ariaLabel)}" class="w-full h-[240px] sm:h-[270px]">
      <defs>
        <linearGradient id="lifeosTradingPriceArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#06b6d4" stop-opacity="0.28" />
          <stop offset="100%" stop-color="#06b6d4" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${gridMarkup}
      <path d="${areaPath}" fill="url(#lifeosTradingPriceArea)" />
      <path d="${linePath(closes)}" fill="none" stroke="#22d3ee" stroke-width="2" />
      <path d="${linePath(ema9)}" fill="none" stroke="#a855f7" stroke-width="1.4" opacity="0.88" />
      <path d="${linePath(ema21)}" fill="none" stroke="#f59e0b" stroke-width="1.4" opacity="0.88" />
      ${signalMarkup}
      <line x1="${pad.left}" y1="${lastY.toFixed(1)}" x2="${width - pad.right}" y2="${lastY.toFixed(1)}" stroke="#22d3ee" stroke-dasharray="2 2" opacity="0.65" />
      <rect x="${width - pad.right + 2}" y="${pillY.toFixed(1)}" width="68" height="18" rx="4" fill="#0891b2" />
      <text x="${width - pad.right + 36}" y="${(pillY + 12.5).toFixed(1)}" text-anchor="middle" fill="#ffffff" font-size="10" font-weight="bold" font-family="monospace">${lastClose.toFixed(precision)}</text>
    </svg>`;
  }

  function renderMobileTabs() {
    const wrap = document.getElementById('trMobileTabs');
    if (wrap) {
      const tabs = [
        { id: 'chart', label: 'Grafik' },
        { id: 'positions', label: `Panel (${pState.positions.length})` },
        { id: 'logs', label: 'Log AI' },
      ];
      wrap.innerHTML = tabs
        .map((t) => {
          const active = mobileTab === t.id;
          const cls = active
            ? 'flex-1 py-2 rounded-xl text-xs font-bold bg-violet-600 text-white transition'
            : 'flex-1 py-2 rounded-xl text-xs font-semibold bg-white/5 text-slate-300 border border-white/10 transition';
          return `<button type="button" data-tr-mobile-tab="${t.id}" class="${cls}">${esc(t.label)}</button>`;
        })
        .join('');
    }

    const chartCol = document.getElementById('trChartColumn');
    const posCol = document.getElementById('trPositionsColumn');
    const logsCol = document.getElementById('trLogsColumn');
    if (chartCol) {
      chartCol.classList.toggle('hidden', mobileTab !== 'chart');
      chartCol.classList.add('md:block');
    }
    if (posCol) {
      posCol.classList.toggle('hidden', mobileTab !== 'positions');
      posCol.classList.add('md:block');
    }
    if (logsCol) {
      logsCol.classList.toggle('hidden', mobileTab !== 'logs');
      logsCol.classList.add('md:block');
    }
  }

  function renderRightTabs() {
    const wrap = document.getElementById('trRightTabs');
    if (!wrap) return;
    const histCount = getActiveTradeHistory().length;
    const tabs = [
      { id: 'positions', label: `Posisi (${pState.positions.length})` },
      { id: 'screener', label: 'Gainer/Loser' },
      { id: 'history', label: `Riwayat (${histCount})` },
    ];
    wrap.innerHTML = tabs
      .map((t) => {
        const active = rightTab === t.id;
        const cls = active
          ? 'flex-1 py-1.5 rounded-lg text-[11px] font-bold bg-cyan-500 text-slate-950 transition'
          : 'flex-1 py-1.5 rounded-lg text-[11px] font-semibold bg-white/5 text-slate-300 hover:bg-white/10 transition';
        return `<button type="button" data-tr-right-tab="${t.id}" class="${cls}">${esc(t.label)}</button>`;
      })
      .join('');
  }

  function renderRightPanel() {
    const container = document.getElementById('trRightPanelContent');
    if (!container) return;

    if (rightTab === 'positions') {
      if (pState.positions.length === 0) {
        container.innerHTML =
          '<p class="text-xs text-slate-400 py-8 text-center">Belum ada posisi terbuka.</p>';
        return;
      }
      const rows = pState.positions
        .map((p) => {
          const mark = getMarkPrice(p);
          const prec = p.precision || getPrecisionForPrice(mark);
          const useLivePnl = execMode === 'LIVE' && typeof p.unrealizedPnl === 'number' && Number.isFinite(p.unrealizedPnl);
          const calc = calcNetTrade({
            side: p.side,
            entryPrice: Number(p.entryPrice) || 0,
            exitPrice: mark,
            amountUsdt: Number(p.amountUsdt) || 0,
            leverage: Number(p.leverage) || 1,
            feePct: pState.feePct,
            slippagePct: pState.slippagePct,
            fundingPct: pState.fundingPct,
          });
          const shownPnl = useLivePnl ? p.unrealizedPnl : calc.netPnl;
          const sideCls = p.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400';
          const pnlCls = shownPnl >= 0 ? 'text-emerald-400 font-bold tabular-nums' : 'text-rose-400 font-bold tabular-nums';
          const metaLine = useLivePnl
            ? `Margin/Val: $${(Number(p.amountUsdt) || 0).toFixed(2)} • Qty: ${Number(p.size || 0).toFixed(4)}`
            : `Size: $${(Number(p.amountUsdt) || 0).toFixed(0)} • Cost: -$${calc.totalCosts.toFixed(2)}`;
          const badgeTxt = p.holdSide === 'spot' ? 'SPOT' : `${p.leverage || 1}x`;
          return `<div class="bg-slate-950/70 border border-white/10 rounded-xl p-3 text-xs space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-bold text-white">
                <span class="${sideCls}">${esc(p.side)}</span>
                ${esc(p.symbol)}
                <span class="text-[10px] font-medium text-slate-400">${esc(badgeTxt)}</span>
              </span>
              <span class="${pnlCls}">${formatSignedUsd(shownPnl)}</span>
            </div>
            <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400 tabular-nums">
              <span>Entry: $${(Number(p.entryPrice) || 0).toFixed(prec)} • Mark: $${mark.toFixed(prec)}</span>
              <button type="button" data-close-pos="${esc(p.id)}" class="px-2.5 py-1 bg-white/10 hover:bg-white/20 text-white rounded-lg font-semibold transition">Close</button>
            </div>
            <div class="text-[10px] text-slate-500 flex items-center justify-between tabular-nums">
              <span>${metaLine}</span>
              <span>${esc(p.time || '')}</span>
            </div>
          </div>`;
        })
        .join('');

      container.innerHTML = `<div class="flex justify-end mb-2">
        <button type="button" data-close-all-pos="1" class="text-[11px] text-rose-400 hover:text-rose-300 hover:underline font-semibold">Emergency Close All</button>
      </div>
      <div class="space-y-2 max-h-72 overflow-y-auto custom-scroll pr-1">${rows}</div>`;
      return;
    }

    if (rightTab === 'screener') {
      const list =
        screenerFilter === 'GAINERS'
          ? screener.topGainers
          : screenerFilter === 'LOSERS'
          ? screener.topLosers
          : [...screener.topGainers, ...screener.topLosers];

      const filterBtns = ['ALL', 'GAINERS', 'LOSERS']
        .map((f) => {
          const active = screenerFilter === f;
          const cls = active
            ? 'px-2.5 py-1 rounded-lg text-[10px] font-bold bg-violet-600 text-white transition'
            : 'px-2.5 py-1 rounded-lg text-[10px] font-semibold bg-white/5 text-slate-400 hover:bg-white/10 transition';
          return `<button type="button" data-screener-filter="${f}" class="${cls}">${f}</button>`;
        })
        .join('');

      const rows = list.length
        ? list
            .map((item) => {
              const chgCls = item.changePct >= 0 ? 'text-emerald-400 font-bold tabular-nums' : 'text-rose-400 font-bold tabular-nums';
              const sign = item.changePct >= 0 ? '+' : '';
              return `<div class="bg-slate-950/70 border border-white/10 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
                <div class="min-w-0">
                  <div class="font-bold text-white truncate">${esc(item.symbol)}</div>
                  <div class="text-[10px] text-slate-400 truncate">${esc(item.setup)} • Vol $${(item.volumeUsdt / 1e6).toFixed(0)}M</div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <span class="${chgCls}">${sign}${item.changePct.toFixed(1)}%</span>
                  <button type="button" data-open-screener="${esc(item.symbol)}" data-open-price="${esc(item.price)}" class="px-2.5 py-1 bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 border border-cyan-500/30 rounded-lg text-[10px] font-semibold transition">Buka</button>
                </div>
              </div>`;
            })
            .join('')
        : '<p class="text-xs text-slate-400 py-6 text-center">Belum ada data screener.</p>';

      container.innerHTML = `<div class="flex items-center justify-between gap-1 mb-2.5">
        <div class="flex items-center gap-1">${filterBtns}</div>
        <button type="button" data-refresh-screener="1" class="px-2.5 py-1 rounded-lg text-[10px] font-semibold bg-white/5 hover:bg-white/10 border border-white/10 text-cyan-300 transition">Scan</button>
      </div>
      <div class="space-y-1.5 max-h-72 overflow-y-auto custom-scroll pr-1">${rows}</div>`;
      return;
    }

    // History tab
    const activeHistory = getActiveTradeHistory();
    if (activeHistory.length === 0) {
      container.innerHTML =
        '<p class="text-xs text-slate-400 py-8 text-center">Belum ada trade tertutup.</p>';
      return;
    }

    const rows = activeHistory
      .map((t) => {
        const net = Number(t.netPnl) || 0;
        const gross = Number(t.grossPnl) || 0;
        const costs = Number(t.totalCosts) || 0;
        const pnlCls = net >= 0 ? 'text-emerald-400 font-bold tabular-nums' : 'text-rose-400 font-bold tabular-nums';
        const sideCls = t.side === 'BUY' ? 'text-emerald-300' : 'text-rose-300';
        const wlTag = net > 0
          ? '<span class="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-bold">WIN</span>'
          : net < 0
          ? '<span class="text-[9px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 font-bold">LOSE</span>'
          : '<span class="text-[9px] px-1.5 py-0.5 rounded bg-slate-500/15 text-slate-300 border border-white/10 font-bold">BE</span>';
        return `<div class="bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-xs space-y-1">
          <div class="flex items-center justify-between gap-2 font-bold">
            <span class="flex items-center gap-1.5"><span class="${sideCls}">${esc(t.side)}</span> ${esc(t.symbol)} ${wlTag}</span>
            <span class="${pnlCls}">${formatSignedUsd(net)}</span>
          </div>
          <div class="text-[10px] text-slate-400 flex items-center justify-between gap-2 tabular-nums">
            <span>Gross: ${formatSignedUsd(gross)} • Cost: -$${costs.toFixed(2)}</span>
            <span>${esc(t.time || '')}</span>
          </div>
          <div class="flex justify-end pt-1">
            <button type="button" data-log-trade-id="${esc(t.id)}" class="px-2 py-0.5 rounded-md bg-violet-600/20 hover:bg-violet-600/35 border border-violet-500/30 text-violet-200 text-[10px] font-semibold transition">Catat ke Keuangan</button>
          </div>
        </div>`;
      })
      .join('');

    container.innerHTML = `<div class="space-y-1.5 max-h-72 overflow-y-auto custom-scroll pr-1">${rows}</div>`;
  }

  function renderLogs() {
    const el = document.getElementById('trLogsList');
    if (!el) return;
    if (logs.length === 0) {
      el.innerHTML = '<p class="text-xs text-slate-500 py-4 text-center">Belum ada log aktivitas.</p>';
      return;
    }
    el.innerHTML = logs
      .map((l) => {
        let typeCls = 'text-cyan-400 font-bold';
        if (l.type === 'BUY') typeCls = 'text-emerald-400 font-bold';
        else if (l.type === 'SELL' || l.type === 'ERROR') typeCls = 'text-rose-400 font-bold';
        else if (l.type === 'WARN') typeCls = 'text-amber-400 font-bold';
        return `<div class="border-b border-white/5 pb-1.5 leading-relaxed">
          <span class="text-slate-500 tabular-nums">[${esc(l.time)}]</span>
          <span class="${typeCls}">${esc(l.type)}</span>
          <span class="text-slate-300 font-sans">${esc(l.text)}</span>
        </div>`;
      })
      .join('');
  }

  function syncInputsFromState(forceAll) {
    const active = document.activeElement;
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (!forceAll && el === active) return;
      if (el.type === 'checkbox') el.checked = Boolean(val);
      else el.value = val;
    };

    setVal('trAiEngine', pState.aiEngine);
    setVal('trGroqApiKey', groqApiKey);
    setVal('trAutoPickScreener', pState.autoPickScreener);
    setVal('trOrderAmount', pState.orderAmountUsdt);
    setVal('trLeverage', pState.leverage);
    setVal('trDailyLossLimit', pState.dailyLossLimitUsdt);
    setVal('trStopLossPct', pState.stopLossPct);
    setVal('trTakeProfitPct', pState.takeProfitPct);
    setVal('trFeePct', pState.feePct);
    setVal('trSlippagePct', pState.slippagePct);
    setVal('trFundingPct', pState.fundingPct);

    const groqWrap = document.getElementById('trGroqKeyWrap');
    if (groqWrap) groqWrap.classList.toggle('hidden', pState.aiEngine !== 'GROQ');
  }

  function renderAllTrading() {
    renderHeaderStatus();
    renderStats();
    renderPairAndTfButtons();
    renderChart();
    renderMobileTabs();
    renderRightTabs();
    renderRightPanel();
    renderLogs();
    updateNavLiveDot();
  }

  // --- NATIVE <dialog> EXCHANGE BRIDGE MODAL ---
  function renderApiDialog() {
    const tabWrap = document.getElementById('trApiTabs');
    if (tabWrap) {
      const tabs = [
        { id: 'bitget', label: 'Bitget Bridge' },
        { id: 'bridge', label: 'Setup Termux / VPS' },
      ];
      tabWrap.innerHTML = tabs
        .map((t) => {
          const active = apiTab === t.id;
          const cls = active
            ? 'flex-1 py-1.5 rounded-lg text-xs font-bold bg-cyan-500 text-slate-950 transition'
            : 'flex-1 py-1.5 rounded-lg text-xs font-semibold bg-white/5 text-slate-300 hover:bg-white/10 transition';
          return `<button type="button" data-api-tab="${t.id}" class="${cls}">${esc(t.label)}</button>`;
        })
        .join('');
    }

    const bridgePane = document.getElementById('trApiBridgePane');
    const exPane = document.getElementById('trApiExchangePane');
    if (bridgePane) bridgePane.classList.toggle('hidden', apiTab !== 'bridge');
    if (exPane) exPane.classList.toggle('hidden', apiTab === 'bridge');

    const pre = document.getElementById('trBridgeCodePre');
    if (pre && !pre.textContent) pre.textContent = PYTHON_BRIDGE_CODE;

    const modeEl = document.getElementById('trExecMode');
    if (modeEl && document.activeElement !== modeEl) modeEl.value = execMode;

    const liveFields = document.getElementById('trLiveBridgeFields');
    if (liveFields) liveFields.classList.toggle('hidden', execMode !== 'LIVE');

    const marketEl = document.getElementById('trMarketType');
    if (marketEl && document.activeElement !== marketEl) marketEl.value = marketType;

    const urlEl = document.getElementById('trBridgeUrl');
    if (urlEl && document.activeElement !== urlEl) urlEl.value = bridgeUrl;

    const tokenEl = document.getElementById('trBridgeToken');
    if (tokenEl) {
      tokenEl.type = showBridgeToken ? 'text' : 'password';
      if (document.activeElement !== tokenEl) tokenEl.value = bridgeToken;
    }

    const syncEl = document.getElementById('trAutoSyncWallet');
    if (syncEl) syncEl.checked = Boolean(pState.autoSyncWallet);
  }

  function openApiDialog() {
    const dialog = document.getElementById('modalTradingApi');
    if (!dialog) return;
    renderApiDialog();
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function closeApiDialog() {
    const dialog = document.getElementById('modalTradingApi');
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
  }

  async function handleConnectExchange() {
    const modeEl = document.getElementById('trExecMode');
    const targetMode = modeEl && modeEl.value === 'LIVE' ? 'LIVE' : 'PAPER';

    safeSet('bridge_url', bridgeUrl.trim());
    safeSet('bridge_auth_token', bridgeToken.trim());
    safeSet('bridge_market_type', marketType);

    if (targetMode === 'PAPER') {
      stopAgentLoop();
      execMode = 'PAPER';
      exchangeStatus = 'PAPER';
      exchangeBalance = null;
      bridgeCaps = null;
      serverBotState = null;
      serverBotSupported = null;
      liveTradeStats = null;
      liveTradeHistory = [];
      stopWalletTimer();
      const h = host();
      if (h && typeof h.getTradingState === 'function') {
        pState = sanitizePersistentState(h.getTradingState());
      }
      addLog('INFO', 'Mode Paper Trading aktif (Simulasi aman).');
      toast('Mode Paper Trading aktif');
      renderAllTrading();
      closeApiDialog();
      return;
    }

    if (!isValidHttpUrl(bridgeUrl)) {
      addLog('ERROR', 'Masukkan URL Backend Bridge yang valid (https:// atau http://).');
      toast('URL Backend Bridge harus diawali https:// atau http://', 'error');
      return;
    }

    if (!bridgeToken.trim()) {
      addLog('ERROR', 'Masukkan BRIDGE_AUTH_TOKEN dari server bridge kamu.');
      toast('BRIDGE_AUTH_TOKEN wajib diisi', 'error');
      return;
    }

    try {
      const baseUrl = bridgeUrl.trim().replace(/\/$/, '');
      const res = await fetch(`${baseUrl}/api/status?market=${encodeURIComponent(marketType)}`, {
        headers: bridgeHeaders(false),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        addLog('ERROR', 'Token ditolak oleh Bridge (401 Unauthorized).');
        toast('Bridge Auth Token salah', 'error');
        return;
      }
      if (!res.ok || !data.ok) {
        const msg = (data && data.error) || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      execMode = 'LIVE';
      exchangeStatus = 'BITGET_LIVE';
      exchangeBalance = typeof data.balance_usdt === 'number' ? data.balance_usdt : 0;
      liveTradeStats = null;
      liveTradeHistory = [];
      serverBotSupported = data.supports_server_bot === true;
      if (!serverBotSupported) serverBotState = null;
      bridgeCaps = {
        maxOrderUsdt: data.max_order_usdt,
        maxLeverage: data.max_leverage,
        paperTrading: Boolean(data.paper_trading),
        dryRun: Boolean(data.dry_run),
        posMode: data.pos_mode || '',
        supportsServerBot: serverBotSupported,
      };
      addLog(
        'BUY',
        `Terhubung ke Bitget Live (${data.market || marketType})! Saldo: $${exchangeBalance.toFixed(2)} | Max Order: $${data.max_order_usdt ?? '-'} | Max Lev: ${data.max_leverage ?? '-'}x${data.dry_run ? ' [DRY RUN]' : ''}${data.paper_trading ? ' [DEMO]' : ''}`
      );
      toast(`Terhubung ke Bitget Live (${data.market || marketType})`);
      restartWalletTimer();
      await syncWalletFromBridge();
      renderHeaderStatus();
      renderStats();
      renderRightTabs();
      renderRightPanel();
      closeApiDialog();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      addLog('ERROR', `Gagal tes koneksi Bridge: ${msg}`);
      toast(`Gagal terhubung: ${msg}`, 'error');
    }
  }

  function handleDisconnectExchange() {
    stopAgentLoop();
    execMode = 'PAPER';
    exchangeStatus = 'PAPER';
    exchangeBalance = null;
    bridgeCaps = null;
    serverBotState = null;
    serverBotSupported = null;
    liveTradeStats = null;
    liveTradeHistory = [];
    stopWalletTimer();
    const h = host();
    if (h && typeof h.getTradingState === 'function') {
      pState = sanitizePersistentState(h.getTradingState());
    }
    addLog('INFO', 'Koneksi Bitget Bridge diputuskan. Kembali ke Paper Trading.');
    toast('Kembali ke mode Paper Trading', 'info');
    renderAllTrading();
    closeApiDialog();
  }

  // --- EVENT BINDINGS ---
  function bindEvents() {
    const bindClick = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };

    bindClick('trApiBtn', openApiDialog);
    bindClick('trApiCloseBtn', closeApiDialog);
    bindClick('trAgentToggleBtn', toggleAgent);
    bindClick('trServerBotToggleBtn', toggleServerBot);
    bindClick('trServerBotRefreshBtn', () => {
      syncServerBotStatus(true);
    });
    bindClick('trResetPaperBtn', handleResetPaper);
    bindClick('trBuyBtn', () => executeOrder('BUY', 'Manual Order'));
    bindClick('trSellBtn', () => executeOrder('SELL', 'Manual Order'));
    bindClick('trClearLogsBtn', () => {
      logs = [];
      renderLogs();
    });
    bindClick('trConnectExchangeBtn', handleConnectExchange);
    bindClick('trDisconnectExchangeBtn', handleDisconnectExchange);

    bindClick('trToggleBridgeTokenBtn', () => {
      showBridgeToken = !showBridgeToken;
      renderApiDialog();
    });

    bindClick('trToggleGroqKeyBtn', () => {
      showGroqKey = !showGroqKey;
      const inp = document.getElementById('trGroqApiKey');
      if (inp) inp.type = showGroqKey ? 'text' : 'password';
    });

    bindClick('trCopyBridgeBtn', async () => {
      try {
        await navigator.clipboard.writeText(PYTHON_BRIDGE_CODE);
        toast('Perintah setup Bridge disalin ke clipboard');
      } catch {
        toast('Gagal menyalin otomatis. Pilih dan salin manual dari kotak kode.', 'info');
      }
    });

    // Safari fallback for <dialog closedby="any">
    const dialog = document.getElementById('modalTradingApi');
    if (dialog && !('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOutside(e);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e)) dialog.close();
      });
    }

    // Delegated Pair buttons
    const pairWrap = document.getElementById('trPairButtons');
    if (pairWrap) {
      pairWrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-pair-symbol]');
        if (!btn) return;
        const sym = btn.dataset.pairSymbol;
        const known = PAIRS.find((p) => p.symbol === sym);
        if (known) {
          switchPair(known);
        } else if (sym === pState.selectedPair.symbol) {
          loadMarketFeed();
        }
      });
    }

    // Delegated Timeframe buttons
    const tfWrap = document.getElementById('trTimeframeButtons');
    if (tfWrap) {
      tfWrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-tf]');
        if (!btn) return;
        switchTimeframe(btn.dataset.tf);
      });
    }

    // Delegated Mobile tabs
    const mobileWrap = document.getElementById('trMobileTabs');
    if (mobileWrap) {
      mobileWrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-tr-mobile-tab]');
        if (!btn) return;
        mobileTab = btn.dataset.trMobileTab;
        renderMobileTabs();
      });
    }

    // Delegated Right tabs
    const rightTabWrap = document.getElementById('trRightTabs');
    if (rightTabWrap) {
      rightTabWrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-tr-right-tab]');
        if (!btn) return;
        rightTab = btn.dataset.trRightTab;
        renderRightTabs();
        renderRightPanel();
      });
    }

    // Delegated Right panel content actions
    const rightContent = document.getElementById('trRightPanelContent');
    if (rightContent) {
      rightContent.addEventListener('click', (e) => {
        const closeBtn = e.target.closest('[data-close-pos]');
        if (closeBtn) {
          closePosition(closeBtn.dataset.closePos);
          return;
        }
        const closeAllBtn = e.target.closest('[data-close-all-pos]');
        if (closeAllBtn) {
          closeAllPositions();
          return;
        }
        const filterBtn = e.target.closest('[data-screener-filter]');
        if (filterBtn) {
          screenerFilter = filterBtn.dataset.screenerFilter;
          renderRightPanel();
          return;
        }
        const scanBtn = e.target.closest('[data-refresh-screener]');
        if (scanBtn) {
          refreshScreener();
          toast('Memindai Gainer/Loser Bitget...', 'info');
          return;
        }
        const openBtn = e.target.closest('[data-open-screener]');
        if (openBtn) {
          const sym = openBtn.dataset.openScreener;
          const pr = Number(openBtn.dataset.openPrice) || priceMap[sym] || 0;
          mobileTab = 'chart';
          switchPair({
            symbol: sym,
            label: `${sym.replace('USDT', '')}/USDT`,
            base: sym.replace('USDT', ''),
            defaultPrice: pr,
            precision: getPrecisionForPrice(pr),
          });
          return;
        }
        const logBtn = e.target.closest('[data-log-trade-id]');
        if (logBtn) {
          const id = logBtn.dataset.logTradeId;
          const trade = getActiveTradeHistory().find((t) => String(t.id) === String(id));
          const h = host();
          if (trade && h && typeof h.logTradingPnlToFinance === 'function') {
            h.logTradingPnlToFinance(trade);
          }
        }
      });
    }

    // Delegated API dialog tabs
    const apiTabWrap = document.getElementById('trApiTabs');
    if (apiTabWrap) {
      apiTabWrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-api-tab]');
        if (!btn) return;
        apiTab = btn.dataset.apiTab;
        renderApiDialog();
      });
    }

    // Strategy & Cost Model inputs
    const aiEngineEl = document.getElementById('trAiEngine');
    if (aiEngineEl) {
      aiEngineEl.addEventListener('change', () => {
        pState.aiEngine = aiEngineEl.value === 'GROQ' ? 'GROQ' : 'QUANT';
        persistState();
        syncInputsFromState(true);
      });
    }

    const groqEl = document.getElementById('trGroqApiKey');
    if (groqEl) {
      groqEl.addEventListener('input', () => {
        groqApiKey = groqEl.value;
        safeSet('groq_api_key', groqApiKey);
      });
    }

    const autoPickEl = document.getElementById('trAutoPickScreener');
    if (autoPickEl) {
      autoPickEl.addEventListener('change', () => {
        pState.autoPickScreener = Boolean(autoPickEl.checked);
        persistState();
      });
    }

    const bindNumInput = (id, key, transform, onUpdate) => {
      const el = document.getElementById(id);
      if (!el) return;
      const apply = () => {
        const num = Number(el.value);
        if (!Number.isFinite(num)) return;
        pState[key] = transform(num);
        persistState();
        if (typeof onUpdate === 'function') onUpdate();
      };
      el.addEventListener('input', apply);
      el.addEventListener('change', () => {
        apply();
        el.value = pState[key];
      });
    };

    bindNumInput('trOrderAmount', 'orderAmountUsdt', (v) => Math.max(1, v), renderStats);
    bindNumInput('trLeverage', 'leverage', (v) => Math.min(20, Math.max(1, Math.round(v))), renderStats);
    bindNumInput('trDailyLossLimit', 'dailyLossLimitUsdt', (v) => Math.max(0.5, v));
    bindNumInput('trStopLossPct', 'stopLossPct', (v) => Math.max(0.1, v));
    bindNumInput('trTakeProfitPct', 'takeProfitPct', (v) => Math.max(0.1, v));
    bindNumInput('trFeePct', 'feePct', (v) => Math.max(0, v), () => {
      renderHeaderStatus();
      renderStats();
      if (rightTab === 'positions') renderRightPanel();
    });
    bindNumInput('trSlippagePct', 'slippagePct', (v) => Math.max(0, v), () => {
      renderStats();
      if (rightTab === 'positions') renderRightPanel();
    });
    bindNumInput('trFundingPct', 'fundingPct', (v) => v, () => {
      renderStats();
      if (rightTab === 'positions') renderRightPanel();
    });

    // Bridge Modal inputs (kept in localStorage ONLY, never in Firestore!)
    const execModeEl = document.getElementById('trExecMode');
    if (execModeEl) {
      execModeEl.addEventListener('change', () => {
        const liveFields = document.getElementById('trLiveBridgeFields');
        if (liveFields) liveFields.classList.toggle('hidden', execModeEl.value !== 'LIVE');
      });
    }

    const marketEl = document.getElementById('trMarketType');
    if (marketEl) {
      marketEl.addEventListener('change', () => {
        marketType = marketEl.value === 'SPOT' ? 'SPOT' : 'USDT-FUTURES';
        safeSet('bridge_market_type', marketType);
        if (hasStartedFeed) {
          refreshScreener();
          loadMarketFeed();
        }
        if (execMode === 'LIVE' && exchangeStatus === 'BITGET_LIVE') {
          liveTradeStats = null;
          liveTradeHistory = [];
          syncWalletFromBridge();
          renderHeaderStatus();
          renderStats();
          renderRightTabs();
          renderRightPanel();
        }
      });
    }

    const bridgeUrlEl = document.getElementById('trBridgeUrl');
    if (bridgeUrlEl) {
      bridgeUrlEl.addEventListener('input', () => {
        bridgeUrl = bridgeUrlEl.value;
      });
    }

    const bridgeTokenEl = document.getElementById('trBridgeToken');
    if (bridgeTokenEl) {
      bridgeTokenEl.addEventListener('input', () => {
        bridgeToken = bridgeTokenEl.value;
      });
    }

    const autoSyncEl = document.getElementById('trAutoSyncWallet');
    if (autoSyncEl) {
      autoSyncEl.addEventListener('change', () => {
        pState.autoSyncWallet = Boolean(autoSyncEl.checked);
        persistState();
        restartWalletTimer();
      });
    }

    // Reconnect Bitget WebSocket immediately when returning to tab or network comes back
    const reconnectIfNeeded = () => {
      if (!hasStartedFeed) return;
      const isStale = ws && ws.readyState === WebSocket.OPEN && (Date.now() - wsLastMsgTs > WS_STALE_TIMEOUT_MS);
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING || isStale) {
        wsReconnectAttempts = 0;
        connectBitgetWs(feedToken, pState.selectedPair, pState.timeframe, getBitgetInstType());
        refreshScreener();
      }
    };
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) reconnectIfNeeded();
    });
    window.addEventListener('online', reconnectIfNeeded);
  }

  // --- PUBLIC API ---
  function syncFromHost() {
    const h = host();
    if (!h || typeof h.getTradingState !== 'function') return;
    const prevSymbol = pState.selectedPair.symbol;
    const prevTf = pState.timeframe;
    pState = sanitizePersistentState(h.getTradingState());
    syncInputsFromState(false);

    if (hasStartedFeed && (pState.selectedPair.symbol !== prevSymbol || pState.timeframe !== prevTf)) {
      livePrice = Number(priceMap[pState.selectedPair.symbol]) > 0 ? Number(priceMap[pState.selectedPair.symbol]) : 0;
      signals = [];
      loadMarketFeed();
    } else if (isTabActive) {
      renderAllTrading();
    } else {
      updateNavLiveDot();
    }
  }

  function onTabChange(tabId) {
    const entering = tabId === 'trading';
    isTabActive = entering;
    if (entering) {
      ensureMarketStarted();
      syncInputsFromState(false);
      renderAllTrading();
    } else {
      stopIdleFeedsIfSafe();
    }
  }

  function init() {
    if (initialized) return;
    initialized = true;
    const h = host();
    if (h && typeof h.getTradingState === 'function') {
      pState = sanitizePersistentState(h.getTradingState());
      livePrice = Number(priceMap[pState.selectedPair.symbol]) > 0 ? Number(priceMap[pState.selectedPair.symbol]) : 0;
    }
    bindEvents();
    syncInputsFromState(true);
    renderAllTrading();
  }

  window.LifeOSTrading = {
    init,
    onTabChange,
    syncFromHost,
  };
})();
