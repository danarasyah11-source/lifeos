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
    export HOST="127.0.0.1"                 # gunakan 0.0.0.0 hanya di belakang HTTPS tunnel
    export PORT="5000"
    python3 bridge_bitget.py

Catatan keamanan:
- Jangan pernah aktifkan izin Withdraw (Penarikan) pada API Key Bitget.
- Gunakan Cloudflare Tunnel / HTTPS reverse proxy jika diakses dari https://life.btcm.my.id.
"""

from decimal import Decimal, ROUND_DOWN, InvalidOperation
import base64
import hashlib
import hmac
import os
import re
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


def _sign_request(timestamp, method, path, query_string="", body_str=""):
    prehash = f"{timestamp}{method.upper()}{path}{query_string}{body_str}"
    digest = hmac.new(
        BITGET_SECRET_KEY.encode("utf-8"),
        prehash.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.b64encode(digest).decode("utf-8")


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

    if auth:
        ts = str(int(time.time() * 1000))
        headers["ACCESS-KEY"] = BITGET_API_KEY
        headers["ACCESS-SIGN"] = _sign_request(ts, method_u, path, query_string, body_str)
        headers["ACCESS-TIMESTAMP"] = ts
        headers["ACCESS-PASSPHRASE"] = BITGET_PASSPHRASE

    try:
        if method_u == "GET":
            resp = requests.get(url, headers=headers, timeout=REQUEST_TIMEOUT)
        elif method_u == "POST":
            resp = requests.post(url, headers=headers, data=body_str, timeout=REQUEST_TIMEOUT)
        else:
            raise BitgetError(f"HTTP method tidak didukung: {method_u}", status=400)
    except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as exc:
        if is_write:
            raise BitgetError(
                f"Koneksi ke Bitget terputus/timeout saat mengirim order ({exc}). JANGAN kirim ulang otomatis; cek posisi/order di Bitget dulu.",
                code="OUTCOME_UNKNOWN",
                status=502,
                outcome_unknown=True,
                client_oid=client_oid,
            )
        raise BitgetError(f"Gagal menghubungi API Bitget: {exc}", code="NETWORK_ERROR", status=502)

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


def _fetch_futures_pos_mode(symbol="BTCUSDT"):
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
                return mode
    except BitgetError as exc:
        print(f"[PERINGATAN] Gagal deteksi posMode dari /mix/account/account ({target_symbol}): {exc.message}")
    return ""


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

    # Bitget V2 /mix/account/accounts does NOT include posMode; query single account endpoint.
    pos_mode = POS_MODE_OVERRIDE or str((usdt_acc or {}).get("posMode") or "").strip().lower()
    if pos_mode not in ("hedge_mode", "one_way_mode"):
        probe_symbol = symbol or (positions[0]["rawSymbol"] if positions else "BTCUSDT")
        pos_mode = _fetch_futures_pos_mode(probe_symbol) or "one_way_mode"

    return {
        "balance_usdt": round(balance_usdt, 4),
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

    return {
        "balance_usdt": round(balance_usdt, 4),
        "pos_mode": "spot",
        "positions": positions,
    }


def _place_futures_order(symbol, side, amount_usdt, leverage, action, hold_side_req):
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

    if BRIDGE_DRY_RUN:
        return {
            "ok": True,
            "dry_run": True,
            "client_oid": client_oid,
            "message": f"[DRY RUN] {side} {qty_str} {symbol} @ ~${last_pr:.4f} ({lev}x, {pos_mode})",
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
        "message": f"Order Futures {side} {qty_str} {symbol} ({lev}x) terkirim. ID: {order_id}",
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
            "pos_mode": snap["pos_mode"],
            "paper_trading": BITGET_PAPER_TRADING,
            "dry_run": BRIDGE_DRY_RUN,
            "max_order_usdt": MAX_ORDER_USDT,
            "max_leverage": MAX_LEVERAGE,
        })
    except BitgetError as exc:
        return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status


@app.route("/api/balance", methods=["GET", "OPTIONS"])
@require_auth
def api_balance():
    try:
        market = _normalize_market(request.args.get("market"))
        snap = _fetch_spot_state() if market == "SPOT" else _fetch_futures_state()
        return jsonify({
            "ok": True,
            "exchange": "bitget",
            "market": market,
            "balance_usdt": snap["balance_usdt"],
            "pos_mode": snap["pos_mode"],
            "positions": snap["positions"],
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
        if market == "SPOT":
            result = _place_spot_order(symbol, side, amount_usdt, action)
        else:
            result = _place_futures_order(symbol, side, amount_usdt, leverage, action, hold_side)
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


if __name__ == "__main__":
    host = os.getenv("HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "5000"))
    missing = _check_config()
    if missing:
        print(f"[PERINGATAN] Env variable belum lengkap: {', '.join(missing)}")
    print(
        f"Bitget Bridge aktif di http://{host}:{port} | market={DEFAULT_MARKET_MODE} "
        f"| paper={BITGET_PAPER_TRADING} | dry_run={BRIDGE_DRY_RUN} "
        f"| max_order=${MAX_ORDER_USDT} | max_lev={MAX_LEVERAGE}x"
    )
    app.run(host=host, port=port, threaded=True)
