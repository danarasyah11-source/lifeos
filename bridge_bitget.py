#!/usr/bin/env python3
"""
Bitget V2 Real Trading Bridge for LifeOS (https://life.btcm.my.id)

Menjalankan server Flask lokal (di Termux / VPS) agar API Key, Secret Key,
dan Passphrase Bitget TIDAK pernah disimpan atau dikirim dari browser.

Instalasi di Termux / Linux:
    pip install flask flask-cors requests

Contoh menjalankan (di Termux / VPS — ganti dengan nilai milikmu sendiri):
    export BITGET_API_KEY="bg_xxx..."
    export BITGET_SECRET_KEY="xxx..."
    export BITGET_PASSPHRASE="passphrase_kamu"
    export BRIDGE_AUTH_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
    export BITGET_MARKET_MODE="futures"     # futures atau spot
    export BITGET_MARGIN_MODE="isolated"    # isolated atau crossed
    export MAX_ORDER_USDT="50"              # batas aman per order (USDT)
    export MAX_LEVERAGE="5"                 # batas aman leverage futures
    export BITGET_PAPER_TRADING="false"     # true jika pakai Demo API Key Bitget
    export BRIDGE_DRY_RUN="false"           # true untuk uji payload tanpa kirim order asli
    export BOT_AUTO_START="false"           # true agar bot 24/7 langsung jalan saat skrip start
    export HOST="127.0.0.1"                 # gunakan 0.0.0.0 hanya di belakang HTTPS tunnel
    export PORT="5000"
    python3 bridge_bitget.py

Catatan keamanan:
- Jangan pernah aktifkan izin Withdraw (Penarikan) pada API Key Bitget.
- Gunakan Cloudflare Tunnel / HTTPS reverse proxy jika diakses dari https://life.btcm.my.id.
"""

from decimal import Decimal, ROUND_DOWN, ROUND_UP, InvalidOperation
import base64
import hashlib
import hmac
import os
import re
import threading
import time
import uuid
from functools import wraps
from urllib.parse import urlencode

import requests
from flask import Flask, jsonify, request
from flask_cors import CORS

BITGET_BASE_URL = os.getenv("BITGET_BASE_URL", "https://api.bitget.com").rstrip("/")
BITGET_API_KEY = os.getenv("BITGET_API_KEY", "").strip()
BITGET_SECRET_KEY = os.getenv("BITGET_SECRET_KEY", "").strip()
BITGET_PASSPHRASE = os.getenv("BITGET_PASSPHRASE", "").strip()
BRIDGE_AUTH_TOKEN = os.getenv("BRIDGE_AUTH_TOKEN", "").strip()

DEFAULT_MARKET_MODE = os.getenv("BITGET_MARKET_MODE", "futures").strip().lower()
MARGIN_MODE = os.getenv("BITGET_MARGIN_MODE", "isolated").strip().lower()
if MARGIN_MODE not in ("isolated", "crossed"):
    MARGIN_MODE = "isolated"

MAX_ORDER_USDT = float(os.getenv("MAX_ORDER_USDT", "50"))
MAX_LEVERAGE = int(float(os.getenv("MAX_LEVERAGE", "5")))
BITGET_PAPER_TRADING = os.getenv("BITGET_PAPER_TRADING", "false").strip().lower() == "true"
BRIDGE_DRY_RUN = os.getenv("BRIDGE_DRY_RUN", "false").strip().lower() == "true"
BOT_AUTO_START = os.getenv("BOT_AUTO_START", "false").strip().lower() == "true"
_raw_pos_mode = os.getenv("BITGET_POSITION_MODE", "").strip().lower()
if _raw_pos_mode in ("hedge", "hedge_mode"):
    POS_MODE_OVERRIDE = "hedge_mode"
elif _raw_pos_mode in ("one_way", "one-way", "one_way_mode"):
    POS_MODE_OVERRIDE = "one_way_mode"
else:
    POS_MODE_OVERRIDE = ""

ALLOWED_ORIGINS = [
    o.strip()
    for o in os.getenv(
        "BRIDGE_ALLOWED_ORIGINS",
        "https://life.btcm.my.id,http://localhost:8765,http://127.0.0.1:8765",
    ).split(",")
    if o.strip()
]

SYMBOL_RE = re.compile(r"^[A-Z0-9]{2,20}USDT$")
REQUEST_TIMEOUT = 15
FUTURES_GRANULARITY_MAP = {"1m": "1m", "5m": "5m", "15m": "15m", "1h": "1H"}
SPOT_GRANULARITY_MAP = {"1m": "1min", "5m": "5min", "15m": "15min", "1h": "1h"}

app = Flask(__name__)
CORS(
    app,
    resources={r"/api/*": {"origins": ALLOWED_ORIGINS}},
    allow_headers=["Content-Type", "Authorization", "X-Bridge-Token"],
    methods=["GET", "POST", "OPTIONS"],
)


class BitgetError(Exception):
    def __init__(self, message, code="BRIDGE_ERROR", status=400, outcome_unknown=False, client_oid=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.outcome_unknown = outcome_unknown
        self.client_oid = client_oid


def _check_config():
    missing = []
    if not BITGET_API_KEY:
        missing.append("BITGET_API_KEY")
    if not BITGET_SECRET_KEY:
        missing.append("BITGET_SECRET_KEY")
    if not BITGET_PASSPHRASE:
        missing.append("BITGET_PASSPHRASE")
    if not BRIDGE_AUTH_TOKEN:
        missing.append("BRIDGE_AUTH_TOKEN")
    return missing


def _normalize_market(raw_value=None):
    val = (raw_value or DEFAULT_MARKET_MODE or "futures").strip().upper()
    if val in ("SPOT",):
        return "SPOT"
    if val in ("FUTURES", "USDT-FUTURES", "MIX", "PERP"):
        return "USDT-FUTURES"
    raise BitgetError(f"Market tidak didukung: {raw_value}. Gunakan SPOT atau USDT-FUTURES.", status=400)


def _round_down_step(value, step_str=None, decimals=None):
    try:
        dec_val = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return "0"
    if dec_val <= 0:
        return "0"

    if step_str:
        try:
            step = Decimal(str(step_str))
            if step > 0:
                units = (dec_val / step).to_integral_value(rounding=ROUND_DOWN)
                dec_val = units * step
        except (InvalidOperation, ValueError):
            pass

    if decimals is not None:
        try:
            places = max(0, int(decimals))
            quant = Decimal("1") if places == 0 else Decimal("1." + ("0" * places))
            dec_val = dec_val.quantize(quant, rounding=ROUND_DOWN)
        except (InvalidOperation, ValueError):
            pass

    formatted = format(dec_val.normalize(), "f")
    return formatted if formatted not in ("", "-0") else "0"


def _round_price(value, price_place=None, price_end_step=None, rounding=ROUND_DOWN):
    try:
        dec_val = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return "0"
    if dec_val <= 0:
        return "0"

    places = None
    if price_place is not None and str(price_place).strip() != "":
        try:
            places = max(0, int(float(price_place)))
        except (ValueError, TypeError):
            places = None
    if places is None:
        if dec_val < Decimal("0.1"):
            places = 6
        elif dec_val < Decimal("1"):
            places = 5
        elif dec_val < Decimal("10"):
            places = 4
        else:
            places = 2

    end_step = Decimal("1")
    if price_end_step is not None and str(price_end_step).strip() != "":
        try:
            parsed_step = Decimal(str(price_end_step))
            if parsed_step > 0:
                end_step = parsed_step
        except (InvalidOperation, ValueError):
            pass

    scale = Decimal("1") if places == 0 else (Decimal("10") ** (-places))
    tick = end_step * scale
    if tick > 0:
        units = (dec_val / tick).to_integral_value(rounding=rounding)
        dec_val = units * tick
        if dec_val <= 0:
            dec_val = tick

    quant = Decimal("1") if places == 0 else Decimal("1." + ("0" * places))
    dec_val = dec_val.quantize(quant, rounding=rounding)
    formatted = format(dec_val, "f")
    if "." in formatted:
        formatted = formatted.rstrip("0").rstrip(".")
    return formatted if formatted not in ("", "-0") else "0"


def _compute_futures_tpsl(last_pr, side, sl_pct, tp_pct, price_place=None, price_end_step=None):
    """Compute Bitget server-side preset TP/SL trigger price strings from entry %."""
    preset_tp = None
    preset_sl = None
    entry_dec = Decimal(str(last_pr))

    if tp_pct is not None and float(tp_pct) > 0:
        tp_f = float(tp_pct)
        if tp_f >= 1000:
            raise BitgetError("Take Profit (%) terlalu besar (maks < 1000%).", status=400)
        raw_tp = entry_dec * (Decimal("1") + (Decimal(str(tp_f)) / Decimal("100"))) if side == "BUY" else entry_dec * (Decimal("1") - (Decimal(str(tp_f)) / Decimal("100")))
        rounding = ROUND_UP if side == "BUY" else ROUND_DOWN
        if raw_tp > 0:
            cand = _round_price(raw_tp, price_place, price_end_step, rounding=rounding)
            cand_dec = Decimal(cand)
            if cand_dec > 0 and ((side == "BUY" and cand_dec > entry_dec) or (side == "SELL" and cand_dec < entry_dec)):
                preset_tp = cand

    if sl_pct is not None and float(sl_pct) > 0:
        sl_f = float(sl_pct)
        if sl_f >= 95:
            raise BitgetError("Stop Loss (%) terlalu besar (maks < 95%).", status=400)
        raw_sl = entry_dec * (Decimal("1") - (Decimal(str(sl_f)) / Decimal("100"))) if side == "BUY" else entry_dec * (Decimal("1") + (Decimal(str(sl_f)) / Decimal("100")))
        rounding = ROUND_DOWN if side == "BUY" else ROUND_UP
        if raw_sl > 0:
            cand = _round_price(raw_sl, price_place, price_end_step, rounding=rounding)
            cand_dec = Decimal(cand)
            if cand_dec > 0 and ((side == "BUY" and cand_dec < entry_dec) or (side == "SELL" and cand_dec > entry_dec)):
                preset_sl = cand

    return preset_tp, preset_sl


def _sign_request(timestamp, method, path, query_string="", body_str=""):
    prehash = f"{timestamp}{method.upper()}{path}{query_string}{body_str}"
    digest = hmac.new(
        BITGET_SECRET_KEY.encode("utf-8"),
        prehash.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.b64encode(digest).decode("utf-8")


_HTTP_LOCAL = threading.local()
_POS_MODE_CACHE = {"mode": "", "ts": 0.0}
_POS_MODE_CACHE_LOCK = threading.Lock()
POS_MODE_CACHE_TTL_SEC = 300.0
GET_MAX_RETRIES = 2


def _get_http_session():
    sess = getattr(_HTTP_LOCAL, "session", None)
    if sess is None:
        if hasattr(requests, "Session"):
            sess = requests.Session()
        else:
            sess = requests
        _HTTP_LOCAL.session = sess
    return sess


def _reset_http_session():
    sess = getattr(_HTTP_LOCAL, "session", None)
    if sess is not None and sess is not requests and hasattr(sess, "close"):
        try:
            sess.close()
        except Exception:
            pass
    _HTTP_LOCAL.session = None


def _short_network_error(exc):
    raw = str(exc or "")
    low = raw.lower()
    if "nameresolutionerror" in low or "failed to resolve" in low or "errno 7" in low:
        return "DNS gagal resolve api.bitget.com (sinyal HP sempat putus atau DNS ISP bermasalah)"
    if "connecttimeout" in low or "readtimeout" in low or "timed out" in low:
        return "Koneksi ke api.bitget.com timeout"
    if "connectionerror" in low or "connection aborted" in low or "remote disconnected" in low:
        return "Koneksi ke api.bitget.com terputus sementara"
    return raw[:180] if len(raw) > 180 else raw


def bitget_request(method, path, params=None, body=None, auth=True, is_write=False, client_oid=None):
    import json

    method_u = method.upper()
    query_string = ""
    if params:
        clean_params = {k: str(v) for k, v in params.items() if v is not None}
        if clean_params:
            query_string = "?" + urlencode(clean_params)

    body_str = json.dumps(body, separators=(",", ":")) if body is not None else ""
    url = f"{BITGET_BASE_URL}{path}{query_string}"

    headers = {
        "Content-Type": "application/json",
        "locale": "en-US",
    }
    if BITGET_PAPER_TRADING:
        headers["paptrading"] = "1"

    max_attempts = (1 + GET_MAX_RETRIES) if (method_u == "GET" and not is_write) else 1
    resp = None
    last_exc = None
    for attempt in range(max_attempts):
        if auth:
            ts = str(int(time.time() * 1000))
            headers["ACCESS-KEY"] = BITGET_API_KEY
            headers["ACCESS-SIGN"] = _sign_request(ts, method_u, path, query_string, body_str)
            headers["ACCESS-TIMESTAMP"] = ts
            headers["ACCESS-PASSPHRASE"] = BITGET_PASSPHRASE

        sess = _get_http_session()
        try:
            if method_u == "GET":
                resp = sess.get(url, headers=headers, timeout=REQUEST_TIMEOUT)
            elif method_u == "POST":
                resp = sess.post(url, headers=headers, data=body_str, timeout=REQUEST_TIMEOUT)
            else:
                raise BitgetError(f"HTTP method tidak didukung: {method_u}", status=400)
            last_exc = None
            break
        except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as exc:
            last_exc = exc
            _reset_http_session()
            if attempt + 1 < max_attempts:
                time.sleep(0.6 * (attempt + 1))
                continue

    if last_exc is not None:
        short_err = _short_network_error(last_exc)
        if is_write:
            raise BitgetError(
                f"Koneksi ke Bitget terputus/timeout saat mengirim order ({short_err}). JANGAN kirim ulang otomatis; cek posisi/order di Bitget dulu.",
                code="OUTCOME_UNKNOWN",
                status=502,
                outcome_unknown=True,
                client_oid=client_oid,
            )
        raise BitgetError(f"Gagal menghubungi API Bitget: {short_err}", code="NETWORK_ERROR", status=502)

    try:
        payload = resp.json()
    except ValueError:
        if is_write:
            raise BitgetError(
                f"Respons Bitget tidak terbaca (HTTP {resp.status_code}). Cek posisi/order di Bitget sebelum mencoba lagi.",
                code="OUTCOME_UNKNOWN",
                status=502,
                outcome_unknown=True,
                client_oid=client_oid,
            )
        raise BitgetError(f"Respons Bitget bukan JSON (HTTP {resp.status_code}).", code="BAD_RESPONSE", status=502)

    if str(payload.get("code")) != "00000":
        msg = payload.get("msg") or f"Bitget error code {payload.get('code')}"
        raise BitgetError(msg, code=str(payload.get("code")), status=400 if resp.status_code < 500 else 502)

    return payload.get("data")


def _extract_bearer_token():
    auth_header = request.headers.get("Authorization", "")
    if auth_header.lower().startswith("bearer "):
        return auth_header[7:].strip()
    return request.headers.get("X-Bridge-Token", "").strip()


def require_auth(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if request.method == "OPTIONS":
            return ("", 204)
        missing = _check_config()
        if missing:
            return jsonify({
                "ok": False,
                "error": f"Environment variable bridge belum lengkap: {', '.join(missing)}",
            }), 500
        provided = _extract_bearer_token()
        if not provided or not hmac.compare_digest(provided, BRIDGE_AUTH_TOKEN):
            return jsonify({
                "ok": False,
                "error": "Unauthorized: BRIDGE_AUTH_TOKEN salah atau kosong.",
            }), 401
        return fn(*args, **kwargs)
    return wrapper


def _format_symbol_label(raw_symbol):
    if raw_symbol.endswith("USDT"):
        return f"{raw_symbol[:-4]}/USDT"
    return raw_symbol


def _fetch_futures_pos_mode(symbol="BTCUSDT", force=False):
    now = time.time()
    with _POS_MODE_CACHE_LOCK:
        cached_mode = _POS_MODE_CACHE["mode"]
        cached_ts = _POS_MODE_CACHE["ts"]
        if not force and cached_mode and (now - cached_ts) < POS_MODE_CACHE_TTL_SEC:
            return cached_mode

    target_symbol = (symbol or "BTCUSDT").strip().upper()
    if not SYMBOL_RE.match(target_symbol):
        target_symbol = "BTCUSDT"
    try:
        single_acc = bitget_request(
            "GET",
            "/api/v2/mix/account/account",
            params={
                "symbol": target_symbol,
                "productType": "USDT-FUTURES",
                "marginCoin": "USDT",
            },
            auth=True,
        )
        if isinstance(single_acc, dict):
            mode = str(single_acc.get("posMode") or "").strip().lower()
            if mode in ("hedge_mode", "one_way_mode"):
                with _POS_MODE_CACHE_LOCK:
                    _POS_MODE_CACHE["mode"] = mode
                    _POS_MODE_CACHE["ts"] = now
                return mode
    except BitgetError as exc:
        if cached_mode:
            return cached_mode
        print(f"[PERINGATAN] Gagal deteksi posMode dari /mix/account/account ({target_symbol}): {exc.message}")
    return cached_mode or ""


def _fetch_futures_state(symbol=None):
    accounts = bitget_request(
        "GET",
        "/api/v2/mix/account/accounts",
        params={"productType": "USDT-FUTURES"},
        auth=True,
    ) or []
    usdt_acc = next((a for a in accounts if str(a.get("marginCoin", "")).upper() == "USDT"), None)
    if not usdt_acc and accounts:
        usdt_acc = accounts[0]
    balance_usdt = float((usdt_acc or {}).get("available") or (usdt_acc or {}).get("usdtEquity") or 0)

    raw_positions = bitget_request(
        "GET",
        "/api/v2/mix/position/all-position",
        params={"productType": "USDT-FUTURES", "marginCoin": "USDT"},
        auth=True,
    ) or []

    positions = []
    for p in raw_positions:
        total = float(p.get("total") or 0)
        if total <= 0:
            continue
        raw_symbol = str(p.get("symbol") or "").upper()
        hold_side = str(p.get("holdSide") or "long").lower()
        side = "BUY" if hold_side == "long" else "SELL"
        entry = float(p.get("openPriceAvg") or p.get("averageOpenPrice") or 0)
        mark = float(p.get("markPrice") or entry or 0)
        lev = int(float(p.get("leverage") or 1))
        margin_size = float(p.get("marginSize") or ((total * entry) / max(lev, 1)))
        unrealized = float(p.get("unrealizedPL") or 0)
        ts_ms = int(float(p.get("cTime") or time.time() * 1000))
        time_str = time.strftime("%H:%M:%S", time.localtime(ts_ms / 1000))
        positions.append({
            "id": f"{raw_symbol}_{hold_side}",
            "symbol": _format_symbol_label(raw_symbol),
            "rawSymbol": raw_symbol,
            "side": side,
            "holdSide": hold_side,
            "market": "USDT-FUTURES",
            "entryPrice": entry,
            "markPrice": mark,
            "amountUsdt": round(margin_size, 4),
            "leverage": lev,
            "size": total,
            "unrealizedPnl": unrealized,
            "precision": 4 if mark > 0 and mark < 10 else 2,
            "time": time_str,
        })

    # Bitget V2 /mix/account/accounts does NOT include posMode; query single account endpoint (cached 5m).
    pos_mode = POS_MODE_OVERRIDE or str((usdt_acc or {}).get("posMode") or "").strip().lower()
    if pos_mode not in ("hedge_mode", "one_way_mode"):
        probe_symbol = symbol or (positions[0]["rawSymbol"] if positions else "BTCUSDT")
        pos_mode = _fetch_futures_pos_mode(probe_symbol) or "one_way_mode"

    raw_equity = (usdt_acc or {}).get("usdtEquity")
    if raw_equity is not None and str(raw_equity).strip() != "":
        equity_usdt = float(raw_equity)
    else:
        equity_usdt = balance_usdt + sum(p["amountUsdt"] + p["unrealizedPnl"] for p in positions)

    return {
        "balance_usdt": round(balance_usdt, 4),
        "equity_usdt": round(equity_usdt, 4),
        "pos_mode": pos_mode,
        "positions": positions,
    }


def _fetch_spot_state():
    assets = bitget_request("GET", "/api/v2/spot/account/assets", auth=True) or []
    usdt_row = next((a for a in assets if str(a.get("coin", "")).upper() == "USDT"), None)
    balance_usdt = float((usdt_row or {}).get("available") or 0)

    tickers_raw = bitget_request("GET", "/api/v2/spot/market/tickers", auth=False) or []
    price_lookup = {}
    for t in tickers_raw:
        sym = str(t.get("symbol") or "").upper()
        pr = float(t.get("lastPr") or 0)
        if sym and pr > 0:
            price_lookup[sym] = pr

    positions = []
    for a in assets:
        coin = str(a.get("coin") or "").upper()
        if not coin or coin == "USDT":
            continue
        avail = float(a.get("available") or 0)
        if avail <= 0:
            continue
        raw_symbol = f"{coin}USDT"
        mark = price_lookup.get(raw_symbol, 0)
        if mark <= 0:
            continue
        val_usdt = avail * mark
        if val_usdt < 1.0:
            continue
        positions.append({
            "id": f"SPOT_{raw_symbol}",
            "symbol": f"{coin}/USDT",
            "rawSymbol": raw_symbol,
            "side": "BUY",
            "holdSide": "spot",
            "market": "SPOT",
            "entryPrice": mark,
            "markPrice": mark,
            "amountUsdt": round(val_usdt, 4),
            "leverage": 1,
            "size": avail,
            "unrealizedPnl": 0.0,
            "precision": 4 if mark < 10 else 2,
            "time": "Spot",
        })

    equity_usdt = balance_usdt + sum(p["amountUsdt"] for p in positions)
    return {
        "balance_usdt": round(balance_usdt, 4),
        "equity_usdt": round(equity_usdt, 4),
        "pos_mode": "spot",
        "positions": positions,
    }


_HISTORY_CACHE = {"ts": 0.0, "data": None}
_HISTORY_CACHE_LOCK = threading.Lock()
HISTORY_CACHE_TTL_SEC = 15.0


def compute_trade_stats(trades, source="unknown"):
    rows = trades if isinstance(trades, list) else []
    wins = 0
    losses = 0
    breakeven = 0
    realized_net = 0.0
    for t in rows:
        try:
            net = float(t.get("netPnl") or 0.0)
        except (ValueError, TypeError):
            net = 0.0
        realized_net += net
        if net > 0:
            wins += 1
        elif net < 0:
            losses += 1
        else:
            breakeven += 1
    total = len(rows)
    win_rate = round((wins / total) * 100.0, 1) if total > 0 else 0.0
    return {
        "total_trades": total,
        "wins": wins,
        "losses": losses,
        "breakeven": breakeven,
        "win_rate": win_rate,
        "realized_net_pnl": round(realized_net, 4),
        "source": source,
    }


def _invalidate_history_cache():
    with _HISTORY_CACHE_LOCK:
        _HISTORY_CACHE["ts"] = 0.0


def _fetch_futures_history_stats(force=False):
    now = time.time()
    with _HISTORY_CACHE_LOCK:
        cached = _HISTORY_CACHE["data"]
        if not force and cached is not None and (now - _HISTORY_CACHE["ts"]) < HISTORY_CACHE_TTL_SEC:
            return cached

    now_ms = int(now * 1000)
    start_ms = now_ms - (29 * 86400 * 1000)
    try:
        data = bitget_request(
            "GET",
            "/api/v2/mix/position/history-position",
            params={
                "productType": "USDT-FUTURES",
                "startTime": str(start_ms),
                "endTime": str(now_ms),
                "limit": "100",
            },
            auth=True,
        )
    except BitgetError as exc:
        print(f"[PERINGATAN] Gagal mengambil history-position Bitget: {exc.message}")
        return cached

    raw_list = []
    if isinstance(data, dict):
        raw_list = data.get("list") or []
    elif isinstance(data, list):
        raw_list = data

    parsed = []
    for r in raw_list:
        if not isinstance(r, dict):
            continue
        raw_symbol = str(r.get("symbol") or "").upper()
        if not raw_symbol:
            continue
        hold_side = str(r.get("holdSide") or r.get("posSide") or "long").lower()
        side = "BUY" if hold_side == "long" else "SELL"
        try:
            entry = float(r.get("openAvgPrice") or r.get("openPriceAvg") or 0)
            exit_p = float(r.get("closeAvgPrice") or r.get("closePriceAvg") or 0)
            gross_pnl = float(r.get("pnl") if r.get("pnl") is not None else (r.get("cumRealisedPnl") or 0))
            if r.get("netProfit") is not None and str(r.get("netProfit")).strip() != "":
                net_pnl = float(r.get("netProfit"))
                total_costs = round(gross_pnl - net_pnl, 4)
            else:
                open_fee = abs(float(r.get("openFee") or r.get("openFeeTotal") or 0))
                close_fee = abs(float(r.get("closeFee") or r.get("closeFeeTotal") or 0))
                funding = float(r.get("totalFunding") or 0)
                total_costs = round(open_fee + close_fee - funding, 4)
                net_pnl = gross_pnl - total_costs
        except (ValueError, TypeError):
            continue
        try:
            ts_ms = int(float(r.get("uTime") or r.get("updatedTime") or r.get("cTime") or r.get("createdTime") or now_ms))
        except (ValueError, TypeError):
            ts_ms = now_ms
        lt = time.localtime(ts_ms / 1000.0)
        pos_id = str(r.get("positionId") or f"{raw_symbol}_{hold_side}_{ts_ms}")
        parsed.append({
            "id": f"bg_{pos_id}",
            "symbol": _format_symbol_label(raw_symbol),
            "rawSymbol": raw_symbol,
            "side": side,
            "entry": entry,
            "exit": exit_p,
            "grossPnl": round(gross_pnl, 4),
            "totalCosts": round(total_costs, 4),
            "netPnl": round(net_pnl, 4),
            "time": time.strftime("%H:%M:%S", lt),
            "date": time.strftime("%Y-%m-%d", lt),
            "tsMs": ts_ms,
            "source": "bitget",
        })

    parsed.sort(key=lambda x: x.get("tsMs", 0), reverse=True)
    result = {
        "trade_stats": compute_trade_stats(parsed, source="bitget_futures_history"),
        "trade_history": parsed[:50],
    }
    with _HISTORY_CACHE_LOCK:
        _HISTORY_CACHE["ts"] = now
        _HISTORY_CACHE["data"] = result
    return result


def _place_futures_order(symbol, side, amount_usdt, leverage, action, hold_side_req, sl_pct=None, tp_pct=None):
    if action == "close":
        pos_data = _fetch_futures_state(symbol=symbol)
        matches = [p for p in pos_data["positions"] if p["rawSymbol"] == symbol]
        if hold_side_req:
            matches = [p for p in matches if p["holdSide"] == hold_side_req.lower()]
        if not matches:
            raise BitgetError(f"Tidak ada posisi Futures terbuka untuk {symbol}.", status=404)
        target = matches[0]
        payload = {
            "symbol": symbol,
            "productType": "USDT-FUTURES",
        }
        if pos_data.get("pos_mode") == "hedge_mode":
            payload["holdSide"] = target["holdSide"]
        client_oid = f"lo_cls_{uuid.uuid4().hex[:20]}"
        if BRIDGE_DRY_RUN:
            return {
                "ok": True,
                "dry_run": True,
                "client_oid": client_oid,
                "message": f"[DRY RUN] Tutup {target['holdSide'].upper()} {symbol} ({target['size']})",
                "payload": payload,
            }
        data = bitget_request(
            "POST",
            "/api/v2/mix/order/close-positions",
            body=payload,
            auth=True,
            is_write=True,
            client_oid=client_oid,
        )
        return {
            "ok": True,
            "dry_run": False,
            "client_oid": client_oid,
            "message": f"Posisi {target['holdSide'].upper()} {symbol} berhasil ditutup di Bitget.",
            "data": data,
        }

    # Open market futures order
    if amount_usdt <= 0 or amount_usdt > MAX_ORDER_USDT:
        raise BitgetError(
            f"Nominal order ${amount_usdt:.2f} di luar batas MAX_ORDER_USDT (${MAX_ORDER_USDT:.2f}).",
            status=400,
        )
    lev = min(MAX_LEVERAGE, max(1, int(leverage)))
    if leverage > MAX_LEVERAGE:
        raise BitgetError(
            f"Leverage {leverage}x melebihi batas aman MAX_LEVERAGE ({MAX_LEVERAGE}x).",
            status=400,
        )

    pos_state = _fetch_futures_state(symbol=symbol)
    pos_mode = pos_state["pos_mode"]

    contracts = bitget_request(
        "GET",
        "/api/v2/mix/market/contracts",
        params={"productType": "USDT-FUTURES", "symbol": symbol},
        auth=False,
    ) or []
    if not contracts:
        raise BitgetError(f"Kontrak futures {symbol} tidak ditemukan di Bitget.", status=404)
    c = contracts[0]
    volume_place = int(c.get("volumePlace") or 4)
    size_multiplier = c.get("sizeMultiplier")
    min_trade_num = float(c.get("minTradeNum") or 0)
    price_place = c.get("pricePlace")
    price_end_step = c.get("priceEndStep")

    ticker = bitget_request(
        "GET",
        "/api/v2/mix/market/ticker",
        params={"productType": "USDT-FUTURES", "symbol": symbol},
        auth=False,
    ) or []
    if isinstance(ticker, list):
        ticker = ticker[0] if ticker else {}
    last_pr = float((ticker or {}).get("lastPr") or 0)
    if last_pr <= 0:
        raise BitgetError(f"Gagal membaca harga mark {symbol} dari Bitget.", status=502)

    notional = amount_usdt * lev
    raw_qty = notional / last_pr
    qty_str = _round_down_step(raw_qty, step_str=size_multiplier, decimals=volume_place)
    qty_num = float(qty_str)
    if qty_num <= 0 or (min_trade_num > 0 and qty_num < min_trade_num):
        raise BitgetError(
            f"Ukuran order {qty_str} di bawah minimum Bitget ({min_trade_num}) untuk {symbol}. Naikkan nominal order.",
            status=400,
        )

    preset_tp, preset_sl = _compute_futures_tpsl(
        last_pr, side, sl_pct, tp_pct, price_place=price_place, price_end_step=price_end_step
    )

    side_lower = "buy" if side == "BUY" else "sell"
    client_oid = f"lo_{uuid.uuid4().hex[:24]}"
    payload = {
        "symbol": symbol,
        "productType": "USDT-FUTURES",
        "marginMode": MARGIN_MODE,
        "marginCoin": "USDT",
        "size": qty_str,
        "side": side_lower,
        "orderType": "market",
        "clientOid": client_oid,
    }
    if pos_mode == "hedge_mode":
        payload["tradeSide"] = "open"
    if preset_tp:
        payload["presetStopSurplusPrice"] = preset_tp
    if preset_sl:
        payload["presetStopLossPrice"] = preset_sl

    tpsl_note = ""
    if preset_tp or preset_sl:
        parts = []
        if preset_tp:
            parts.append(f"TP ${preset_tp}")
        if preset_sl:
            parts.append(f"SL ${preset_sl}")
        tpsl_note = " | " + ", ".join(parts)

    if BRIDGE_DRY_RUN:
        return {
            "ok": True,
            "dry_run": True,
            "client_oid": client_oid,
            "preset_tp": preset_tp,
            "preset_sl": preset_sl,
            "message": f"[DRY RUN] {side} {qty_str} {symbol} @ ~${last_pr:.4f} ({lev}x, {pos_mode}){tpsl_note}",
            "payload": payload,
        }

    # Best-effort set leverage before placing order
    lev_body = {
        "symbol": symbol,
        "productType": "USDT-FUTURES",
        "marginCoin": "USDT",
        "leverage": str(lev),
    }
    if pos_mode == "hedge_mode":
        lev_body["holdSide"] = "long" if side == "BUY" else "short"
    try:
        bitget_request("POST", "/api/v2/mix/account/set-leverage", body=lev_body, auth=True)
    except BitgetError:
        pass

    data = bitget_request(
        "POST",
        "/api/v2/mix/order/place-order",
        body=payload,
        auth=True,
        is_write=True,
        client_oid=client_oid,
    )
    order_id = (data or {}).get("orderId", "")
    return {
        "ok": True,
        "dry_run": False,
        "order_id": order_id,
        "client_oid": client_oid,
        "preset_tp": preset_tp,
        "preset_sl": preset_sl,
        "message": f"Order Futures {side} {qty_str} {symbol} ({lev}x){tpsl_note} terkirim. ID: {order_id}",
        "data": data,
    }


def _place_spot_order(symbol, side, amount_usdt, action):
    symbols = bitget_request(
        "GET",
        "/api/v2/spot/public/symbols",
        params={"symbol": symbol},
        auth=False,
    ) or []
    if not symbols:
        raise BitgetError(f"Pair spot {symbol} tidak ditemukan di Bitget.", status=404)
    s_info = symbols[0]
    qty_prec = int(s_info.get("quantityPrecision") or 4)
    quote_prec = int(s_info.get("quotePrecision") or 2)
    base_coin = symbol[:-4]

    ticker = bitget_request(
        "GET",
        "/api/v2/spot/market/tickers",
        params={"symbol": symbol},
        auth=False,
    ) or []
    last_pr = float((ticker[0] if ticker else {}).get("lastPr") or 0)
    if last_pr <= 0:
        raise BitgetError(f"Gagal membaca harga spot {symbol} dari Bitget.", status=502)

    client_oid = f"lo_sp_{uuid.uuid4().hex[:20]}"

    if action == "close" or side == "SELL":
        assets = bitget_request("GET", "/api/v2/spot/account/assets", params={"coin": base_coin}, auth=True) or []
        avail_coin = float((assets[0] if assets else {}).get("available") or 0)
        if avail_coin <= 0:
            raise BitgetError(f"Saldo spot {base_coin} kosong.", status=400)
        if action == "close":
            target_qty = avail_coin
        else:
            if amount_usdt <= 0 or amount_usdt > MAX_ORDER_USDT:
                raise BitgetError(
                    f"Nominal order ${amount_usdt:.2f} di luar batas MAX_ORDER_USDT (${MAX_ORDER_USDT:.2f}).",
                    status=400,
                )
            target_qty = min(avail_coin, amount_usdt / last_pr)
        size_str = _round_down_step(target_qty, decimals=qty_prec)
        if float(size_str) <= 0:
            raise BitgetError(f"Ukuran jual {base_coin} terlalu kecil.", status=400)
        side_lower = "sell"
    else:
        if amount_usdt <= 0 or amount_usdt > MAX_ORDER_USDT:
            raise BitgetError(
                f"Nominal order ${amount_usdt:.2f} di luar batas MAX_ORDER_USDT (${MAX_ORDER_USDT:.2f}).",
                status=400,
            )
        size_str = _round_down_step(amount_usdt, decimals=quote_prec)
        if float(size_str) <= 0:
            raise BitgetError("Nominal beli spot terlalu kecil.", status=400)
        side_lower = "buy"

    payload = {
        "symbol": symbol,
        "side": side_lower,
        "orderType": "market",
        "size": size_str,
        "clientOid": client_oid,
    }
    if BRIDGE_DRY_RUN:
        unit = "USDT" if side_lower == "buy" else base_coin
        return {
            "ok": True,
            "dry_run": True,
            "client_oid": client_oid,
            "message": f"[DRY RUN] SPOT {side_lower.upper()} {size_str} {unit} pada {symbol}",
            "payload": payload,
        }

    data = bitget_request(
        "POST",
        "/api/v2/spot/trade/place-order",
        body=payload,
        auth=True,
        is_write=True,
        client_oid=client_oid,
    )
    order_id = (data or {}).get("orderId", "")
    unit = "USDT" if side_lower == "buy" else base_coin
    return {
        "ok": True,
        "dry_run": False,
        "order_id": order_id,
        "client_oid": client_oid,
        "message": f"Order Spot {side_lower.upper()} {size_str} {unit} ({symbol}) terkirim. ID: {order_id}",
        "data": data,
    }


# --- PUBLIC MARKET DATA & QUANT STRATEGY (FOR 24/7 SERVER BOT) ---
def _parse_bitget_candles(rows):
    if not isinstance(rows, list):
        return []
    by_time = {}
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) < 5:
            continue
        try:
            ts_ms = int(float(row[0]))
            open_p = float(row[1])
            high_p = float(row[2])
            low_p = float(row[3])
            close_p = float(row[4])
        except (ValueError, TypeError):
            continue
        if ts_ms <= 0 or open_p <= 0 or high_p <= 0 or low_p <= 0 or close_p <= 0:
            continue
        t_sec = ts_ms // 1000
        by_time[t_sec] = {
            "time": t_sec,
            "open": open_p,
            "high": high_p,
            "low": low_p,
            "close": close_p,
        }
    return [by_time[k] for k in sorted(by_time.keys())][-60:]


def fetch_public_candles(symbol, timeframe="5m", market="USDT-FUTURES", limit=60):
    tf = timeframe if timeframe in FUTURES_GRANULARITY_MAP else "5m"
    if market == "SPOT":
        path = "/api/v2/spot/market/candles"
        params = {
            "symbol": symbol,
            "granularity": SPOT_GRANULARITY_MAP[tf],
            "limit": str(limit),
        }
    else:
        path = "/api/v2/mix/market/candles"
        params = {
            "symbol": symbol,
            "productType": "USDT-FUTURES",
            "granularity": FUTURES_GRANULARITY_MAP[tf],
            "limit": str(limit),
        }
    rows = bitget_request("GET", path, params=params, auth=False) or []
    parsed = _parse_bitget_candles(rows)
    if len(parsed) < 2:
        raise BitgetError(f"Data candle Bitget kosong untuk {symbol} ({tf}).", code="EMPTY_CANDLES", status=502)
    return parsed


def fetch_public_tickers(market="USDT-FUTURES"):
    if market == "SPOT":
        return bitget_request("GET", "/api/v2/spot/market/tickers", auth=False) or []
    return bitget_request(
        "GET",
        "/api/v2/mix/market/tickers",
        params={"productType": "USDT-FUTURES"},
        auth=False,
    ) or []


def pick_screener_candidate(tickers):
    rows = []
    for t in tickers or []:
        if not isinstance(t, dict):
            continue
        sym = str(t.get("symbol") or "").upper()
        if not SYMBOL_RE.match(sym):
            continue
        try:
            vol = float(t.get("usdtVolume") or t.get("quoteVolume") or 0)
            price = float(t.get("lastPr") or 0)
            raw_chg = float(t.get("change24h") or 0)
        except (ValueError, TypeError):
            continue
        if vol <= 5_000_000 or price <= 0:
            continue
        chg_pct = raw_chg * 100.0
        if 4.0 <= chg_pct <= 18.0:
            setup = "PULLBACK_LONG"
        elif -18.0 <= chg_pct <= -4.0:
            setup = "OVERSOLD_BOUNCE"
        else:
            continue
        rows.append({
            "symbol": sym,
            "price": price,
            "change_pct": chg_pct,
            "volume_usdt": vol,
            "setup": setup,
        })
    if not rows:
        return None
    rows.sort(key=lambda x: abs(x["change_pct"]), reverse=True)
    return rows[0]


def calc_ema(values, period):
    if not values:
        return []
    k = 2.0 / (period + 1.0)
    ema = [float(values[0])]
    for val in values[1:]:
        ema.append(float(val) * k + ema[-1] * (1.0 - k))
    return ema


def calc_rsi(closes, period=14):
    if not closes or len(closes) <= period:
        return 50.0
    gains = 0.0
    losses = 0.0
    for i in range(len(closes) - period, len(closes)):
        diff = float(closes[i]) - float(closes[i - 1])
        if diff >= 0:
            gains += diff
        else:
            losses -= diff
    if losses == 0:
        return 100.0
    rs = (gains / period) / (losses / period)
    return 100.0 - (100.0 / (1.0 + rs))


def evaluate_signal(candles):
    if not candles or len(candles) < 25:
        price = float(candles[-1]["close"]) if candles else 0.0
        return "HOLD", {"ema9": price, "ema21": price, "rsi14": 50.0, "price": price}
    closes = [float(c["close"]) for c in candles]
    ema9 = calc_ema(closes, 9)[-1]
    ema21 = calc_ema(closes, 21)[-1]
    rsi14 = calc_rsi(closes, 14)
    price = closes[-1]
    if ema9 > ema21 and rsi14 < 65.0:
        signal = "BUY"
    elif ema9 < ema21 and rsi14 > 35.0:
        signal = "SELL"
    else:
        signal = "HOLD"
    return signal, {
        "ema9": ema9,
        "ema21": ema21,
        "rsi14": rsi14,
        "price": price,
    }


def _parse_optional_pct(val):
    if val is None or str(val).strip() == "":
        return None
    parsed = float(val)
    return parsed if parsed > 0 else None


def _default_bot_symbol():
    raw = os.getenv("BOT_SYMBOL", "SOLUSDT").strip().upper()
    return raw if SYMBOL_RE.match(raw) else "SOLUSDT"


def _default_bot_timeframe():
    raw = os.getenv("BOT_TIMEFRAME", "5m").strip()
    return raw if raw in FUTURES_GRANULARITY_MAP else "5m"


def _default_bot_config():
    try:
        market = _normalize_market(os.getenv("BOT_MARKET", DEFAULT_MARKET_MODE))
    except BitgetError:
        market = "USDT-FUTURES"
    default_amt = min(MAX_ORDER_USDT, max(1.0, float(os.getenv("BOT_ORDER_USDT", "2"))))
    default_lev = min(MAX_LEVERAGE, max(1, int(float(os.getenv("BOT_LEVERAGE", str(min(MAX_LEVERAGE, 5)))))))
    return {
        "market": market,
        "symbol": _default_bot_symbol(),
        "timeframe": _default_bot_timeframe(),
        "amount_usdt": round(default_amt, 4),
        "leverage": 1 if market == "SPOT" else default_lev,
        "sl_pct": max(0.1, float(os.getenv("BOT_SL_PCT", "1.5"))),
        "tp_pct": max(0.1, float(os.getenv("BOT_TP_PCT", "3.0"))),
        "daily_loss_limit_usdt": max(0.5, float(os.getenv("BOT_DAILY_LOSS_LIMIT_USDT", "1.0"))),
        "interval_sec": max(5, int(float(os.getenv("BOT_INTERVAL_SEC", "15")))),
        "cooldown_sec": max(15, int(float(os.getenv("BOT_COOLDOWN_SEC", "60")))),
        "max_positions": max(1, min(5, int(float(os.getenv("BOT_MAX_POSITIONS", "1"))))),
        "auto_pick_screener": os.getenv("BOT_AUTO_PICK_SCREENER", "false").strip().lower() == "true",
    }


class ServerBot:
    """Autonomous 24/7 Quant EMA/RSI bot running inside bridge_bitget.py."""

    def __init__(self):
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread = None
        self._run_gen = 0
        self._config = _default_bot_config()
        self._running = False
        self._spot_entries = {}
        self._spot_closed_trades = []
        self._last_skip_reason = ""
        self._state = {
            "started_at": None,
            "last_tick_at": None,
            "last_price": 0.0,
            "last_signal": "HOLD",
            "last_ema9": 0.0,
            "last_ema21": 0.0,
            "last_rsi14": 50.0,
            "last_order_ts": 0.0,
            "day_key": time.strftime("%Y-%m-%d", time.localtime()),
            "day_start_equity": None,
            "estimated_day_pnl": 0.0,
            "open_positions_count": 0,
            "balance_usdt": None,
            "equity_usdt": None,
            "trades_opened": 0,
            "last_error": "",
            "stop_reason": "",
        }
        self._logs = []

    def _log(self, level, text):
        entry = {
            "id": f"{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}",
            "time": time.strftime("%H:%M:%S", time.localtime()),
            "type": level,
            "text": str(text),
        }
        with self._lock:
            self._logs = [entry] + self._logs[:79]

    def _log_skip_once(self, reason_key, level, text):
        with self._lock:
            if self._last_skip_reason == reason_key:
                return
            self._last_skip_reason = reason_key
        self._log(level, text)

    def is_running(self):
        with self._lock:
            return bool(self._running)

    def update_config(self, updates):
        if not isinstance(updates, dict) or not updates:
            return self.snapshot()
        with self._lock:
            cfg = dict(self._config)

        if "market" in updates and updates["market"] is not None:
            cfg["market"] = _normalize_market(str(updates["market"]))
        if "symbol" in updates and updates["symbol"] is not None:
            sym = str(updates["symbol"]).strip().upper()
            if not SYMBOL_RE.match(sym):
                raise BitgetError(f"Symbol bot tidak valid: {sym}", status=400)
            cfg["symbol"] = sym
        if "timeframe" in updates and updates["timeframe"] is not None:
            tf = str(updates["timeframe"]).strip()
            if tf not in FUTURES_GRANULARITY_MAP:
                raise BitgetError(f"Timeframe bot tidak valid: {tf}", status=400)
            cfg["timeframe"] = tf
        if "amount_usdt" in updates and updates["amount_usdt"] is not None:
            amt = float(updates["amount_usdt"])
            if amt < 1.0 or amt > MAX_ORDER_USDT:
                raise BitgetError(
                    f"Order bot (${amt:.2f}) harus di antara $1.00 dan MAX_ORDER_USDT (${MAX_ORDER_USDT:.2f}).",
                    status=400,
                )
            cfg["amount_usdt"] = round(amt, 4)
        if "leverage" in updates and updates["leverage"] is not None:
            lev = int(float(updates["leverage"]))
            if lev < 1 or lev > MAX_LEVERAGE:
                raise BitgetError(
                    f"Leverage bot ({lev}x) harus di antara 1x dan MAX_LEVERAGE ({MAX_LEVERAGE}x).",
                    status=400,
                )
            cfg["leverage"] = lev
        if cfg["market"] == "SPOT":
            cfg["leverage"] = 1
        if "sl_pct" in updates and updates["sl_pct"] is not None:
            sl = float(updates["sl_pct"])
            if sl < 0.1 or sl >= 95:
                raise BitgetError("Stop Loss (%) bot harus antara 0.1% dan 94.9%.", status=400)
            cfg["sl_pct"] = round(sl, 4)
        if "tp_pct" in updates and updates["tp_pct"] is not None:
            tp = float(updates["tp_pct"])
            if tp < 0.1 or tp >= 1000:
                raise BitgetError("Take Profit (%) bot harus antara 0.1% dan 999%.", status=400)
            cfg["tp_pct"] = round(tp, 4)
        if "daily_loss_limit_usdt" in updates and updates["daily_loss_limit_usdt"] is not None:
            dll = float(updates["daily_loss_limit_usdt"])
            if dll < 0.5:
                raise BitgetError("Max Loss/Hari bot minimal $0.50.", status=400)
            cfg["daily_loss_limit_usdt"] = round(dll, 4)
        if "interval_sec" in updates and updates["interval_sec"] is not None:
            cfg["interval_sec"] = max(5, min(3600, int(float(updates["interval_sec"]))))
        if "cooldown_sec" in updates and updates["cooldown_sec"] is not None:
            cfg["cooldown_sec"] = max(15, min(86400, int(float(updates["cooldown_sec"]))))
        if "max_positions" in updates and updates["max_positions"] is not None:
            cfg["max_positions"] = max(1, min(5, int(float(updates["max_positions"]))))
        if "auto_pick_screener" in updates and updates["auto_pick_screener"] is not None:
            cfg["auto_pick_screener"] = bool(updates["auto_pick_screener"])

        with self._lock:
            self._config = cfg
        return self.snapshot()

    def start(self, updates=None):
        missing = _check_config()
        if missing:
            raise BitgetError(
                f"Environment variable bridge belum lengkap: {', '.join(missing)}",
                status=500,
            )
        if updates:
            self.update_config(updates)

        with self._lock:
            if self._running:
                return self.snapshot()
            self._run_gen += 1
            my_gen = self._run_gen
            self._stop_event = threading.Event()
            stop_ev = self._stop_event
            self._running = True
            self._last_skip_reason = ""
            self._state["started_at"] = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
            self._state["stop_reason"] = ""
            self._state["last_error"] = ""
            cfg = dict(self._config)
            self._thread = threading.Thread(
                target=self._run_loop,
                args=(my_gen, stop_ev),
                daemon=True,
                name="bitget-server-bot",
            )
            thread = self._thread

        self._log(
            "INFO",
            f"Bot 24/7 aktif: {cfg['symbol']} ({cfg['timeframe']}, {cfg['market']}) | "
            f"${cfg['amount_usdt']} lev {cfg['leverage']}x | SL {cfg['sl_pct']}% TP {cfg['tp_pct']}% | "
            f"Max Loss/Hari ${cfg['daily_loss_limit_usdt']}"
            f"{' [DRY RUN]' if BRIDGE_DRY_RUN else ''}"
            f"{' [DEMO]' if BITGET_PAPER_TRADING else ''}",
        )
        thread.start()
        return self.snapshot()

    def stop(self, reason="USER_STOP"):
        with self._lock:
            was_running = self._running
            self._running = False
            self._run_gen += 1
            stop_ev = self._stop_event
            stop_ev.set()
            if was_running:
                self._state["stop_reason"] = reason
        if was_running:
            self._log("INFO", f"Bot 24/7 dihentikan ({reason}).")
        return self.snapshot()

    def _halt_from_tick(self, reason, log_msg):
        with self._lock:
            self._running = False
            self._stop_event.set()
            self._state["stop_reason"] = reason
            self._state["last_error"] = log_msg
        self._log("ERROR", log_msg)

    def _record_spot_closed_trade(self, symbol, entry, exit_price, qty):
        try:
            entry_f = float(entry)
            exit_f = float(exit_price)
            qty_f = float(qty)
        except (ValueError, TypeError):
            return
        if entry_f <= 0 or exit_f <= 0 or qty_f <= 0:
            return
        gross_pnl = (exit_f - entry_f) * qty_f
        now_ms = int(time.time() * 1000)
        lt = time.localtime(now_ms / 1000.0)
        row = {
            "id": f"sp_{now_ms}_{uuid.uuid4().hex[:6]}",
            "symbol": _format_symbol_label(symbol),
            "rawSymbol": symbol,
            "side": "BUY",
            "entry": entry_f,
            "exit": exit_f,
            "grossPnl": round(gross_pnl, 4),
            "totalCosts": 0.0,
            "netPnl": round(gross_pnl, 4),
            "time": time.strftime("%H:%M:%S", lt),
            "date": time.strftime("%Y-%m-%d", lt),
            "tsMs": now_ms,
            "estimated": True,
            "source": "spot_bot",
        }
        with self._lock:
            self._spot_closed_trades = [row] + self._spot_closed_trades[:99]

    def get_spot_trade_stats(self):
        with self._lock:
            rows = list(self._spot_closed_trades)
        return {
            "trade_stats": compute_trade_stats(rows, source="spot_bot"),
            "trade_history": rows[:50],
        }

    def _check_spot_tpsl(self, positions, cfg):
        if cfg["market"] != "SPOT":
            return
        held_map = {p["rawSymbol"]: p for p in positions}
        with self._lock:
            tracked = dict(self._spot_entries)
        for sym, entry in tracked.items():
            pos = held_map.get(sym)
            if not pos:
                with self._lock:
                    self._spot_entries.pop(sym, None)
                continue
            mark = float(pos.get("markPrice") or 0)
            if entry <= 0 or mark <= 0:
                continue
            pct = ((mark - entry) / entry) * 100.0
            if pct <= -abs(cfg["sl_pct"]) or pct >= abs(cfg["tp_pct"]):
                tag = "Take Profit" if pct >= abs(cfg["tp_pct"]) else "Stop Loss"
                self._log("WARN" if tag == "Stop Loss" else "BUY", f"[SPOT] {tag} terpicu ({pct:.2f}%) pada {sym}, menutup...")
                try:
                    res = _place_spot_order(sym, "SELL", cfg["amount_usdt"], "close")
                    self._record_spot_closed_trade(sym, entry, mark, pos.get("size") or (cfg["amount_usdt"] / max(entry, 0.000001)))
                    self._log("ORDER", res.get("message") or f"Tutup spot {sym} terkirim.")
                    with self._lock:
                        self._spot_entries.pop(sym, None)
                except BitgetError as exc:
                    if exc.outcome_unknown:
                        self._halt_from_tick("OUTCOME_UNKNOWN", exc.message)
                        return
                    self._log("ERROR", f"[SPOT] Gagal tutup {sym}: {exc.message}")

    def run_tick(self):
        with self._lock:
            cfg = dict(self._config)
            cur_day = time.strftime("%Y-%m-%d", time.localtime())
            if self._state["day_key"] != cur_day:
                self._state["day_key"] = cur_day
                self._state["day_start_equity"] = None
                self._state["estimated_day_pnl"] = 0.0

        # 1. Sync balance, equity & open positions
        snap = _fetch_spot_state() if cfg["market"] == "SPOT" else _fetch_futures_state(symbol=cfg["symbol"])
        balance_usdt = float(snap.get("balance_usdt") or 0.0)
        positions = snap.get("positions") or []
        equity_usdt = float(snap.get("equity_usdt") if snap.get("equity_usdt") is not None else balance_usdt)

        daily_limit_hit = False
        est_pnl = 0.0
        with self._lock:
            if self._state["day_start_equity"] is None:
                self._state["day_start_equity"] = equity_usdt
            est_pnl = round(equity_usdt - float(self._state["day_start_equity"]), 4)
            self._state["balance_usdt"] = round(balance_usdt, 4)
            self._state["equity_usdt"] = round(equity_usdt, 4)
            self._state["open_positions_count"] = len(positions)
            self._state["estimated_day_pnl"] = est_pnl
            self._state["last_tick_at"] = time.strftime("%H:%M:%S", time.localtime())
            if est_pnl <= -abs(cfg["daily_loss_limit_usdt"]):
                daily_limit_hit = True

        if daily_limit_hit:
            self._halt_from_tick(
                "DAILY_LOSS_LIMIT",
                f"Max Loss/Hari tercapai (Est. PnL ${est_pnl:.2f} <= -${cfg['daily_loss_limit_usdt']:.2f}). Bot 24/7 dihentikan otomatis.",
            )
            return

        # 2. Spot bot-tracked SL/TP check
        if cfg["market"] == "SPOT" and positions:
            self._check_spot_tpsl(positions, cfg)
            if not self.is_running() and self._stop_event.is_set():
                return

        # 3. Optional auto-pick screener when flat
        symbol = cfg["symbol"]
        if cfg["auto_pick_screener"] and len(positions) == 0:
            try:
                tickers = fetch_public_tickers(cfg["market"])
                picked = pick_screener_candidate(tickers)
                if picked and picked["symbol"] != symbol:
                    symbol = picked["symbol"]
                    with self._lock:
                        self._config["symbol"] = symbol
                    self._log(
                        "INFO",
                        f"Screener Auto-Pick: pindah ke {symbol} ({picked['setup']}, {picked['change_pct']:.1f}%).",
                    )
            except BitgetError as exc:
                self._log("WARN", f"Gagal scan screener Bitget: {exc.message}")

        # 4. Fetch real Bitget public candles & compute EMA9/21 + RSI14
        candles = fetch_public_candles(symbol, cfg["timeframe"], cfg["market"], limit=60)
        signal, detail = evaluate_signal(candles)
        with self._lock:
            self._state["last_price"] = detail["price"]
            self._state["last_signal"] = signal
            self._state["last_ema9"] = detail["ema9"]
            self._state["last_ema21"] = detail["ema21"]
            self._state["last_rsi14"] = detail["rsi14"]
            self._state["last_tick_at"] = time.strftime("%H:%M:%S", time.localtime())

        if signal == "HOLD":
            return

        # 5. Guard duplicate symbol & max_positions
        has_symbol_pos = any(p.get("rawSymbol") == symbol for p in positions)
        if cfg["market"] == "SPOT":
            if signal == "SELL":
                if not has_symbol_pos:
                    self._log_skip_once(f"spot_nosell_{symbol}", "INFO", f"Sinyal SELL {symbol} dilewati (tidak ada saldo spot {symbol}).")
                    return
                with self._lock:
                    if symbol not in self._spot_entries:
                        self._log_skip_once(f"spot_untracked_{symbol}", "INFO", f"Sinyal SELL {symbol} dilewati (posisi spot bukan dibuka bot).")
                        return
            else:
                if has_symbol_pos:
                    self._log_skip_once(f"dup_{symbol}", "INFO", f"Sinyal BUY {symbol} dilewati (sudah memegang {symbol}).")
                    return
                if len(positions) >= cfg["max_positions"]:
                    self._log_skip_once(f"maxpos_{len(positions)}", "INFO", f"Sinyal BUY {symbol} dilewati (max posisi {cfg['max_positions']} tercapai).")
                    return
        else:
            if has_symbol_pos:
                self._log_skip_once(f"dup_{symbol}", "INFO", f"Sinyal {signal} {symbol} dilewati (posisi {symbol} masih terbuka).")
                return
            if len(positions) >= cfg["max_positions"]:
                self._log_skip_once(f"maxpos_{len(positions)}", "INFO", f"Sinyal {signal} {symbol} dilewati (max posisi {cfg['max_positions']} tercapai).")
                return

        # 6. Cooldown check
        now_ts = time.time()
        with self._lock:
            elapsed = now_ts - float(self._state["last_order_ts"])
        if elapsed < cfg["cooldown_sec"]:
            return

        # 7. Sufficient balance check (skip for spot SELL close)
        if not (cfg["market"] == "SPOT" and signal == "SELL"):
            if balance_usdt < cfg["amount_usdt"]:
                self._log_skip_once(
                    f"lowbal_{symbol}_{round(balance_usdt, 2)}",
                    "WARN",
                    f"Saldo USDT (${balance_usdt:.2f}) kurang dari Order (${cfg['amount_usdt']:.2f}). Menunggu saldo cukup.",
                )
                return

        with self._lock:
            self._last_skip_reason = ""

        # 8. Execute real order (Futures attaches Bitget server-side preset TP/SL)
        try:
            if cfg["market"] == "SPOT":
                res = _place_spot_order(symbol, signal, cfg["amount_usdt"], "open")
                if signal == "BUY":
                    with self._lock:
                        self._spot_entries[symbol] = detail["price"]
                else:
                    with self._lock:
                        entry_p = self._spot_entries.pop(symbol, None)
                    if entry_p:
                        qty_est = cfg["amount_usdt"] / max(detail["price"], 0.000001)
                        self._record_spot_closed_trade(symbol, entry_p, detail["price"], qty_est)
            else:
                res = _place_futures_order(
                    symbol,
                    signal,
                    cfg["amount_usdt"],
                    cfg["leverage"],
                    "open",
                    None,
                    sl_pct=cfg["sl_pct"],
                    tp_pct=cfg["tp_pct"],
                )
            with self._lock:
                self._state["last_order_ts"] = time.time()
                self._state["trades_opened"] += 1
                self._state["last_error"] = ""
            self._log(
                signal,
                f"Bot Quant (EMA9/21, RSI {detail['rsi14']:.1f}) -> {res.get('message') or 'Order terkirim'}",
            )
        except BitgetError as exc:
            with self._lock:
                self._state["last_order_ts"] = time.time()
            if exc.outcome_unknown:
                self._halt_from_tick("OUTCOME_UNKNOWN", exc.message)
                return
            with self._lock:
                self._state["last_error"] = exc.message
            self._log("ERROR", f"Order bot gagal ({symbol} {signal}): {exc.message}")

    def _run_loop(self, my_gen, stop_ev):
        net_err_streak = 0
        while not stop_ev.is_set():
            with self._lock:
                if my_gen != self._run_gen or not self._running:
                    break
                interval = max(5, int(self._config.get("interval_sec", 15)))
            wait_sec = interval
            try:
                self.run_tick()
                if net_err_streak > 0:
                    self._log("INFO", "Koneksi API Bitget pulih kembali.")
                    net_err_streak = 0
            except BitgetError as exc:
                with self._lock:
                    self._state["last_error"] = exc.message
                if exc.code == "NETWORK_ERROR":
                    net_err_streak += 1
                    wait_sec = min(60, interval * (2 ** min(net_err_streak - 1, 2)))
                    if net_err_streak <= 2 or net_err_streak % 4 == 0:
                        self._log("WARN", f"{exc.message} (jeda {wait_sec}d, percobaan #{net_err_streak})")
                else:
                    net_err_streak = 0
                    self._log("WARN", f"Tick bot error: {exc.message}")
            except Exception as exc:
                net_err_streak = 0
                with self._lock:
                    self._state["last_error"] = str(exc)
                self._log("ERROR", f"Tick bot exception: {exc}")
            stop_ev.wait(wait_sec)

        with self._lock:
            if my_gen == self._run_gen:
                self._running = False

    def snapshot(self):
        with self._lock:
            return {
                "ok": True,
                "running": bool(self._running),
                "paper_trading": BITGET_PAPER_TRADING,
                "dry_run": BRIDGE_DRY_RUN,
                "max_order_usdt": MAX_ORDER_USDT,
                "max_leverage": MAX_LEVERAGE,
                "config": dict(self._config),
                "state": dict(self._state),
                "logs": list(self._logs),
            }


server_bot = ServerBot()


def _get_market_history_bundle(market, force=False):
    if market == "SPOT":
        return server_bot.get_spot_trade_stats()
    return _fetch_futures_history_stats(force=force) or {
        "trade_stats": compute_trade_stats([], source="bitget_futures_history"),
        "trade_history": [],
    }


@app.route("/api/status", methods=["GET", "OPTIONS"])
@require_auth
def api_status():
    try:
        market = _normalize_market(request.args.get("market"))
        snap = _fetch_spot_state() if market == "SPOT" else _fetch_futures_state()
        return jsonify({
            "ok": True,
            "exchange": "bitget",
            "market": market,
            "balance_usdt": snap["balance_usdt"],
            "equity_usdt": snap.get("equity_usdt", snap["balance_usdt"]),
            "pos_mode": snap["pos_mode"],
            "paper_trading": BITGET_PAPER_TRADING,
            "dry_run": BRIDGE_DRY_RUN,
            "max_order_usdt": MAX_ORDER_USDT,
            "max_leverage": MAX_LEVERAGE,
            "supports_server_bot": True,
            "bot_running": server_bot.is_running(),
        })
    except BitgetError as exc:
        return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status


@app.route("/api/balance", methods=["GET", "OPTIONS"])
@require_auth
def api_balance():
    try:
        market = _normalize_market(request.args.get("market"))
        snap = _fetch_spot_state() if market == "SPOT" else _fetch_futures_state()
        hist = _get_market_history_bundle(market, force=False)
        return jsonify({
            "ok": True,
            "exchange": "bitget",
            "market": market,
            "balance_usdt": snap["balance_usdt"],
            "equity_usdt": snap.get("equity_usdt", snap["balance_usdt"]),
            "pos_mode": snap["pos_mode"],
            "positions": snap["positions"],
            "bot_running": server_bot.is_running(),
            "trade_stats": hist["trade_stats"],
            "trade_history": hist["trade_history"],
        })
    except BitgetError as exc:
        return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status


@app.route("/api/stats", methods=["GET", "OPTIONS"])
@require_auth
def api_stats():
    try:
        market = _normalize_market(request.args.get("market"))
        force = str(request.args.get("refresh") or "").strip().lower() in ("1", "true", "yes")
        hist = _get_market_history_bundle(market, force=force)
        return jsonify({
            "ok": True,
            "exchange": "bitget",
            "market": market,
            "trade_stats": hist["trade_stats"],
            "trade_history": hist["trade_history"],
        })
    except BitgetError as exc:
        return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status


@app.route("/api/order", methods=["POST", "OPTIONS"])
@require_auth
def api_order():
    data = request.get_json(silent=True) or {}
    symbol = str(data.get("symbol") or "").strip().upper()
    if not SYMBOL_RE.match(symbol):
        return jsonify({"ok": False, "error": f"Symbol tidak valid: {symbol}"}), 400

    side = str(data.get("side") or "").strip().upper()
    action = str(data.get("action") or "open").strip().lower()
    if action != "close" and side not in ("BUY", "SELL"):
        return jsonify({"ok": False, "error": f"Side tidak valid: {side}"}), 400

    try:
        market = _normalize_market(data.get("market"))
        amount_usdt = float(data.get("amount_usdt") or 0)
        leverage = int(float(data.get("leverage") or 1))
        hold_side = data.get("hold_side")
        sl_pct = _parse_optional_pct(data.get("sl_pct")) if action != "close" else None
        tp_pct = _parse_optional_pct(data.get("tp_pct")) if action != "close" else None
        if market == "SPOT":
            result = _place_spot_order(symbol, side, amount_usdt, action)
        else:
            result = _place_futures_order(
                symbol,
                side,
                amount_usdt,
                leverage,
                action,
                hold_side,
                sl_pct=sl_pct,
                tp_pct=tp_pct,
            )
            if action == "close":
                _invalidate_history_cache()
        return jsonify(result)
    except BitgetError as exc:
        body = {"ok": False, "error": exc.message, "code": exc.code}
        if exc.outcome_unknown:
            body["outcomeUnknown"] = True
        if exc.client_oid:
            body["clientOid"] = exc.client_oid
        return jsonify(body), exc.status
    except (ValueError, TypeError) as exc:
        return jsonify({"ok": False, "error": f"Payload order tidak valid: {exc}"}), 400


@app.route("/api/bot/status", methods=["GET", "OPTIONS"])
@require_auth
def api_bot_status():
    return jsonify(server_bot.snapshot())


@app.route("/api/bot/config", methods=["POST", "OPTIONS"])
@require_auth
def api_bot_config():
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(server_bot.update_config(data))
    except BitgetError as exc:
        return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status
    except (ValueError, TypeError) as exc:
        return jsonify({"ok": False, "error": f"Konfigurasi bot tidak valid: {exc}"}), 400


@app.route("/api/bot/start", methods=["POST", "OPTIONS"])
@require_auth
def api_bot_start():
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(server_bot.start(data if data else None))
    except BitgetError as exc:
        return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status
    except (ValueError, TypeError) as exc:
        return jsonify({"ok": False, "error": f"Konfigurasi bot tidak valid: {exc}"}), 400


@app.route("/api/bot/stop", methods=["POST", "OPTIONS"])
@require_auth
def api_bot_stop():
    return jsonify(server_bot.stop("USER_STOP"))


if __name__ == "__main__":
    host = os.getenv("HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "5000"))
    missing = _check_config()
    if missing:
        print(f"[PERINGATAN] Env variable belum lengkap: {', '.join(missing)}")
    elif BOT_AUTO_START:
        server_bot.start()
        print("[INFO] BOT_AUTO_START=true -> Bot 24/7 otomatis aktif.")
    print(
        f"Bitget Bridge aktif di http://{host}:{port} | market={DEFAULT_MARKET_MODE} "
        f"| paper={BITGET_PAPER_TRADING} | dry_run={BRIDGE_DRY_RUN} "
        f"| auto_bot={BOT_AUTO_START} | max_order=${MAX_ORDER_USDT} | max_lev={MAX_LEVERAGE}x"
    )
    app.run(host=host, port=port, threaded=True)
