const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 8080;
const ROOT = process.cwd();
const SECRET = (process.env.VK_CALLBACK_SECRET || "").trim();
const LOG = process.env.VK_LOG_PATH || "/data/vk_callback.log";
// Комната: проверка доступа через бота + проверка подписи Telegram initData
const ROOM_KEY = (process.env.ROOM_SECRET || "").trim();
const BOT_TOKENS = [process.env.DSBOT_TOKEN || "", process.env.DSBOT_EN_TOKEN || ""].map(function (t) { return t.trim(); }).filter(Boolean);
const ROOM_API = (process.env.ROOM_BOT_URL || "https://bot.domstareishin.ru").replace(/\/+$/, "");

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon",
  ".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff", ".woff2": "font/woff2",
};

function log(line) {
  const rec = new Date().toISOString() + " " + line;
  console.log(rec);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, rec + "\n");
  } catch (e) {}
}

// ---- котировки для тренажёра (серверный прокси + кэш) ----
const PRICE_TTL = 5000;
const priceCache = {};

function fetchJson(url) {
  return new Promise(function (resolve, reject) {
    const req = require("https").get(url, { headers: { "User-Agent": "Mozilla/5.0" } }, function (res) {
      let body = "";
      res.on("data", function (c) { body += c; });
      res.on("end", function () { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.setTimeout(12000, function () { req.destroy(new Error("timeout")); });
  });
}

// ---- Нормализация символа к паре Binance ----
// Binance отдаёт котировки только по паре USDT: symbol=BTC -> 400 Invalid symbol.
// Приводим тикер к виду BTCUSDT и маппим псевдонимы на реальные пары.
const SYMBOL_MAP = {
  "XAU": "PAXGUSDT",   // золото -> PAXG (tokenized gold)
  "TON": "TONUSDT",
  "GRAM": "TONUSDT",   // в Walt TON называется GRAM
  "EURUSD": "EURUSDT",
  "EUR": "EURUSDT"
};
// Пары, у которых котировки на Binance устарели (TONUSDT отдаёт данные только
// до 30.06.2026) — для них берём Yahoo Finance.
const YAHOO_FIRST = {
  "TON": "GRAM-USD", "GRAM": "GRAM-USD",
  "ANT": "ANT", "PAXG": "GC=F"
};
const FX_PAIRS = ["EURUSD", "EURUSDT", "EUR"];

function binSymbol(sym) {
  let code = String(sym || "").toUpperCase();
  if (!code) return "";
  if (code === "FX") code = "EURUSD";
  if (SYMBOL_MAP[code]) return SYMBOL_MAP[code];
  if (/(USDT|USDC|BUSD)$/.test(code)) return code;
  // Котировки приходят в виде BTCUSD / PAXGUSD / TONUSD — Binance ждёт пару к USDT
  if (/USD$/.test(code)) {
    const base = code.slice(0, -3);
    if (base) return base + "USDT";
  }
  return code + "USDT";
}

function isFx(code) {
  return FX_PAIRS.indexOf(String(code || "").toUpperCase()) >= 0;
}


// ---- Yahoo Finance: тикеры, которых нет на Binance (US100, SPY, NVDA, ANT, ALGO...) ----
const YAHOO_MAP = {
  "US100": "^NDX", "SPY": "SPY", "NVDA": "NVDA", "ANT": "ANT", // US100 = Nasdaq-100 (^NDX), не S&P 500
  "ALGO": "ALGO",
  "TRUMP": "TRUMP", "DOGE": "DOGE", "WTI": "CL=F", "BRENTOIL": "BZ=F",
  "NATGAS": "NG=F", "XAG": "SI=F", "XAU": "GC=F", "PAXG": "GC=F",
  "EURUSD": "EURUSD=X", "USDJPY": "JPY=X", "GBPUSD": "GBPUSD=X",
  "XPT": "PL=F", "XPD": "PA=F", "US10Y": "^TNX", "USELESS": "USELESS",
  "PUMP": "PUMP-USD", "ZEC": "ZEC-USD", "WLD": "WLD-USD", "LINK": "LINK-USD",
  "PENGU": "PENGU-USD", "SUI": "SUI-USD", "FIL": "FIL-USD", "ARB": "ARB-USD",
  "MSTR": "MSTR", "COIN": "COIN", "HOOD": "HOOD", "PLTR": "PLTR", "AMD": "AMD",
  "NBIS": "NBIS-USD", "1000NOT": "NOT-USD", "NOT": "NOT-USD"
};
function yahooSymbol(sym) {
  const s = String(sym || "").toUpperCase();
  if (YAHOO_MAP[s]) return YAHOO_MAP[s];
  // уже готовый тикер Yahoo (например, GRAM-USD, PUMP-USD)
  if (/[-\.]/.test(s) && /^[A-Z0-9\.\-]+$/.test(s)) return s;
  return null;
}
async function yahooChart(sym, interval, limit) {
  const y = yahooSymbol(sym);
  if (!y) return null;
  const iv = interval || "1h";
  const url = "https://query2.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(y) +
    "?interval=" + iv + "&range=" + (iv === "1d" ? "1mo" : "5d");
  try {
    const d = await fetchJson(url);
    const r = d && d.chart && d.chart.result && d.chart.result[0];
    if (!r || !r.timestamp) return null;
    const q = r.indicators && r.indicators.quote && r.indicators.quote[0];
    if (!q || !q.close) return null;
    const out = [];
    for (let i = 0; i < r.timestamp.length; i++) {
      const c = q.close[i];
      if (!c) continue;
      out.push([r.timestamp[i], q.open[i] || c, q.high[i] || c, q.low[i] || c, c]);
    }
    return out.length ? out.slice(-limit) : null;
  } catch (e) { return null; }
}
async function yahooQuote(sym) {
  const y = yahooSymbol(sym);
  if (!y) return null;
  try {
    const d = await fetchJson("https://query2.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(y) + "?interval=1d&range=5d");
    const r = d && d.chart && d.chart.result && d.chart.result[0];
    if (!r) return null;
    const meta = r.meta || {};
    const p = parseFloat(meta.regularMarketPrice);
    if (!(p > 0)) return null;
    // изменение за 24ч: последняя закрытая дневная свеча против предыдущей
    let chg = 0;
    const cl = r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close;
    const closes = (cl || []).filter(function (x) { return typeof x === "number" && x > 0; });
    if (closes.length >= 2) {
      const prev = closes[closes.length - 2];
      if (prev > 0) chg = (p - prev) / prev * 100;
    } else {
      const prev = parseFloat(meta.previousClose);
      if (isFinite(prev) && prev > 0) chg = (p - prev) / prev * 100;
    }
    return { price: p, chg: chg };
  } catch (e) { return null; }
}

async function getPrice(sym) {
  const raw = String(sym || "").toUpperCase();
  if (!raw) return null;
  const code = binSymbol(raw);
  const now = Date.now();
  if (priceCache[code] && now - priceCache[code].t < PRICE_TTL) return priceCache[code].v;
  let v = null;
  const yFirst = YAHOO_FIRST[raw];
  if (yFirst) {
    const q = await yahooQuote(yFirst);
    if (q) v = q.price;
  }
  if (!v) {
    try {
      const d = await fetchJson("https://data-api.binance.vision/api/v3/ticker/price?symbol=" + code);
      const p = parseFloat(d.price);
      if (p > 0) v = p;
    } catch (e) { v = null; }
  }
  if (!v) {
    const q = await yahooQuote(raw);
    if (q) v = q.price;
  }
  if (v) priceCache[code] = { t: now, v: v };
  return v;
}


// ---- Свечи для графика тренажёра (реальное время) ----
const chartCache = {};
const CHART_TTL = 2000;


// ---- Плитки: цена + изменение за 24 часа для набора инструментов ----
async function getTicker24(sym) {
  const code = binSymbol(sym);
  const raw = String(sym || "").toUpperCase();
  const yFirst = YAHOO_FIRST[raw];
  if (yFirst) {
    const q = await yahooQuote(yFirst);
    if (q) return q;
  }
  try {
    const d = await fetchJson("https://data-api.binance.vision/api/v3/ticker/24hr?symbol=" + code);
    const p = parseFloat(d.lastPrice);
    const ch = parseFloat(d.priceChangePercent);
    if (p > 0 && isFinite(ch)) return { price: p, chg: ch };
  } catch (e) {}
  const q = await yahooQuote(sym);
  if (q) return q;
  return null;
}

const DEFAULT_TILES = ["BTC", "ETH", "SOL", "ZEC", "XAU", "US100", "SPY", "NVDA", "PUMP", "LINK"];

async function getTiles(list) {
  const out = {};
  await Promise.all(list.map(async function (sym) {
    const t = await getTicker24(sym);
    if (t) out[sym] = t;
  }));
  return out;
}

async function getCandles(sym, limit, interval) {
  const code = binSymbol(sym);
  if (!code) return [];
  const key = code + "|" + interval + "|" + limit;
  const now = Date.now();
  if (chartCache[key] && now - chartCache[key].t < CHART_TTL) return chartCache[key].v;
  let out = [];
  const yFirst = YAHOO_FIRST[String(sym || "").toUpperCase()];
  if (yFirst) {
    const y = await yahooChart(yFirst, interval, limit);
    if (y && y.length) {
      chartCache[key] = { t: now, v: y };
      return y;
    }
  }
  try {
    const url = "https://data-api.binance.vision/api/v3/klines?symbol=" + code +
      "&interval=" + interval + "&limit=" + limit;
    const d = await fetchJson(url);
    if (Array.isArray(d)) {
      out = d.map(function (k) {
        return [Math.floor(k[0] / 1000), parseFloat(k[1]), parseFloat(k[2]), parseFloat(k[3]), parseFloat(k[4])];
      });
    }
  } catch (e) { out = []; }
  if (!out.length) {
    const y = await yahooChart(sym, interval, limit);
    if (y) out = y;
  }
  if (out.length) chartCache[key] = { t: now, v: out };
  return out;
}

function serveFile(req, res) {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  let file = path.normalize(path.join(ROOT, urlPath));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end("forbidden"); return; }
  fs.stat(file, function (err, st) {
    if (!err && st.isDirectory()) file = path.join(file, "index.html");
    fs.readFile(file, function (e2, buf) {
      if (e2) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream" });
      res.end(buf);
    });
  });
}


// ---- Комната: проверка доступа ----
function verifyInitData(initData) {
  if (!initData || !BOT_TOKENS.length) return null;
  const crypto = require("crypto");
  const q = {};
  initData.split("&").forEach(function (part) {
    const i = part.indexOf("=");
    if (i > 0) q[decodeURIComponent(part.slice(0, i))] = decodeURIComponent(part.slice(i + 1).replace(/\+/g, " "));
  });
  const hash = q.hash; if (!hash) return null;
  const dataCheck = Object.keys(q).filter(function (k) { return k !== "hash"; })
    .sort().map(function (k) { return k + "=" + q[k]; }).join("\n");
  for (let i = 0; i < BOT_TOKENS.length; i++) {
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKENS[i]).digest();
    const check = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
    if (check !== hash) continue;
    try { return q.user ? JSON.parse(q.user) : null; } catch (e) { return null; }
  }
  return null;
}

function botRoom(p, body) {
  return new Promise(function (resolve) {
    const data = body ? JSON.stringify(body) : null;
    const req = require("https").request(ROOM_API + p, {
      method: body ? "POST" : "GET",
      headers: Object.assign({
        "X-Room-Key": ROOM_KEY, "Accept": "application/json",
      }, body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
    }, function (res) {
      let raw = "";
      res.on("data", function (d) { raw += d; });
      res.on("end", function () {
        try { resolve(JSON.parse(raw)); } catch (e) { resolve({ ok: false, reason: "bad_answer" }); }
      });
    });
    req.on("error", function () { resolve({ ok: false, reason: "bot_unreachable" }); });
    req.setTimeout(20000, function () { req.destroy(); resolve({ ok: false, reason: "bot_timeout" }); });
    if (data) req.write(data);
    req.end();
  });
}

function checkRoomAccess(initData) {
  const user = verifyInitData(initData);
  if (!user) return Promise.resolve({ ok: false, reason: "no_signature" });
  if (!ROOM_KEY) return Promise.resolve({ ok: false, reason: "no_secret" });
  return botRoom("/api/room/check?uid=" + encodeURIComponent(String(user.id))).then(function (r) {
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || "no_access" };
    r.uid = String(user.id);
    return r;
  });
}

// ---- ИИ-разбор сделки (Railway Cloud Agent) ----
// Цифры считает сервер (как в боте), модель объясняет смысл.
// Ни одна цифра в тексте разбора не приходит от модели.
const AI_URL = "https://backboard.railway.com/api/v1/agent";
const MAINT = { "default": 0.012 };
const AI_MAX_REQ = 20;            // запросов на пользователя в сутки
const AI_MAX_TOK = 120000;        // токенов на пользователя в сутки
const AI_QUOTA_PATH = "/data/ai_quota.json";

function aiCfg() {
  return {
    token: (process.env.RAILWAY_API_TOKEN || "").trim(),
    project: (process.env.DSBOT_PROJECT_ID || "").trim(),
    env: (process.env.DSBOT_ENV_ID || "").trim(),
    model: (process.env.DSBOT_AI_MODEL || "claude-haiku-5-5").trim(),
  };
}

function todayMsk() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Moscow" });
}

function readQuota() {
  try {
    if (fs.existsSync(AI_QUOTA_PATH)) return JSON.parse(fs.readFileSync(AI_QUOTA_PATH, "utf-8"));
  } catch (e) {}
  return {};
}

function writeQuota(q) {
  try {
    fs.mkdirSync(path.dirname(AI_QUOTA_PATH), { recursive: true });
    fs.writeFileSync(AI_QUOTA_PATH, JSON.stringify(q));
  } catch (e) {}
}

function quotaState(uid) {
  const q = readQuota();
  const k = todayMsk() + "|" + uid;
  const rec = q[k] || { requests: 0, tokens: 0 };
  return { requests: rec.requests, tokens: rec.tokens, maxRequests: AI_MAX_REQ, maxTokens: AI_MAX_TOK, key: k };
}

function quotaAdd(uid, tokens) {
  const q = readQuota();
  const st = quotaState(uid);
  const rec = q[st.key] || { requests: 0, tokens: 0 };
  rec.requests += 1;
  rec.tokens += tokens;
  q[st.key] = rec;
  writeQuota(q);
}

// Ликвидация: 100%/плечо минус поддерживающая маржа.
function liqPrice(side, entry, lev) {
  const frac = (1 / lev) - (MAINT["default"] || 0.012);
  if (frac <= 0) return null;
  return side === "short" ? entry * (1 + frac) : entry * (1 - frac);
}

// Цифровая часть разбора — считает сервер, не модель.
function computeTrade(t) {
  const entry = Number(t.entry), exit_ = Number(t.exit || t.entry);
  const lev = Number(t.lev || 1), margin = Number(t.margin || 0);
  const pnl = Number(t.pnl || 0), fee = Number(t.fee || 0);
  const side = t.side === "short" ? "short" : "long";
  const priceMovePct = ((exit_ - entry) / entry) * 100;
  const movePct = priceMovePct * (side === "long" ? 1 : -1);
  const liq = liqPrice(side, entry, lev);
  const liqDist = liq ? ((liq - entry) / entry) * 100 : null;
  const stopMove = 0.05 / lev;                    // риск-рамка: 5% маржи
  const stop = side === "short" ? entry * (1 + stopMove) : entry * (1 - stopMove);
  const take = side === "short" ? entry * (1 - 2 * stopMove) : entry * (1 + 2 * stopMove);
  const riskMargin = Math.abs(stop - entry) / entry * lev * margin;
  const roiPct = margin ? (pnl / margin) * 100 : null;
  const stopPct = t.stopPct != null && isFinite(Number(t.stopPct)) ? Number(t.stopPct) : null;
  const takePct = t.takePct != null && isFinite(Number(t.takePct)) ? Number(t.takePct) : null;
  const userStop = stopPct != null ? (side === "short" ? entry * (1 + stopPct / 100) : entry * (1 - stopPct / 100)) : null;
  const userTake = takePct != null ? (side === "short" ? entry * (1 - takePct / 100) : entry * (1 + takePct / 100)) : null;
  return {
    sym: t.sym || "", side: side, entry: entry, exit: exit_, lev: lev,
    margin: margin, pnl: pnl, fee: fee, move_pct: movePct, price_move_pct: priceMovePct,
    liq: liq, liq_distance_pct: liqDist,
    recommended_stop: stop, recommended_take: take,
    risk_budget_pct: 5, risk_margin: riskMargin,
    stop_beyond_liq: liq ? (side === "short" ? stop > liq : stop < liq) : false,
    roi_pct: roiPct,
    stop_pct: stopPct, take_pct: takePct, user_stop: userStop, user_take: userTake,
    reason: t.reason || "",
  };
}

function numbersText(c) {
  const L = [];
  L.push("Цифры сделки");
  L.push(c.side.toUpperCase() + " " + c.sym + ": вход " + c.entry.toFixed(4) + " → выход " + c.exit.toFixed(4));
  L.push("Движение цены: " + (c.price_move_pct >= 0 ? "+" : "") + c.price_move_pct.toFixed(2) + "% · по позиции: " + (c.move_pct >= 0 ? "+" : "") + c.move_pct.toFixed(2) + "% · плечо " + c.lev.toFixed(0) + "x");
  if (c.pnl) L.push("Результат: " + (c.pnl >= 0 ? "+" : "") + c.pnl.toFixed(2) + " баллов (комиссия " + c.fee.toFixed(2) + ")");
  if (c.roi_pct !== null) L.push("В процентах от маржи: " + (c.roi_pct >= 0 ? "+" : "") + c.roi_pct.toFixed(1) + "%");
  if (c.liq) L.push("Ликвидация при " + c.lev.toFixed(0) + "x: " + c.liq.toFixed(4) + " (" + (c.liq_distance_pct >= 0 ? "+" : "") + c.liq_distance_pct.toFixed(1) + "% от входа)");
  L.push("Стоп по риск-рамке (5% депозита): " + c.recommended_stop.toFixed(4));
  L.push("Цель по рамке 2R: " + c.recommended_take.toFixed(4));
  if (c.risk_margin) L.push("Убыток при таком стопе: " + c.risk_margin.toFixed(2) + " маржи");
  if (c.stop_pct != null) L.push("Стоп участника: -" + c.stop_pct.toFixed(2) + "% (" + c.user_stop.toFixed(4) + ")");
  if (c.take_pct != null) L.push("Цель участника: +" + c.take_pct.toFixed(2) + "% (" + c.user_take.toFixed(4) + ")");
  if (c.reason) L.push("Причина закрытия: " + c.reason);
  if (c.stop_beyond_liq) L.push("Внимание: стоп по рамке оказался за ликвидацией — при таком плече уровень риска надо сузить.");
  return L.join("\n");
}

const AI_PROMPT = [
  "Ты — аналитик в проекте «Дом старейшин». Пишешь разбор сделки на русском.",
  "",
  "Правила:",
  "- БЕЗ ХОЛОСТЫХ СЛОВ. Коротко, по делу, как в разборе для новичка.",
  "- НИ ОДНОЙ ЦИФРЫ ОТ СЕБЯ. Все числа уже посчитаны и приведены ниже — используй только их.",
  "- Если чисел не хватает для вывода — прямо скажи, чего не хватает.",
  "- Не хвали и не моральничай. Разбор — инструмент, а не оценка личности.",
  "- Без обещаний доходности. Без призывов вложить деньги.",
  "- Не выдумывай новости, которых не было в данных.",
  "- Не вызывай инструменты и не анализируй окружение: нужен только текст разбора сделки.",
  "- Структура ответа (3–4 коротких абзаца, можно списком):",
  "  1) Что произошло по факту: вход, направление, итог.",
  "  2) Где была ошибка или где всё было правильно — по риск-рамке.",
  "  3) Какие уровни смотреть в следующий раз (зоны, а не «держись»).",
  "  4) Что повторяемо, а что было удачей.",
  "",
  "Данные сделки:",
  "{D}",
].join("\n");


// ---- Разбор по правилам: сервер пишет текст сам, модель только дописывает ----
function ruleReview(c) {
  const L = [];
  const dir = c.side === "short" ? "шорт" : "лонг";
  const win = c.pnl >= 0;

  L.push("1) Что произошло. " + dir.toUpperCase() + " " + (c.sym || "") + ": вошли по " +
    c.entry.toFixed(4) + ", закрылись по " + c.exit.toFixed(4) + ". Цена прошла " +
    (c.price_move_pct >= 0 ? "+" : "") + c.price_move_pct.toFixed(2) + "%, это " +
    (c.move_pct >= 0 ? "плюс" : "минус") + " " + Math.abs(c.move_pct).toFixed(2) + "% по позиции. Итог по сделке: " +
    (c.pnl >= 0 ? "+" : "") + c.pnl.toFixed(2) + " баллов" +
    (c.roi_pct !== null ? ", это " + (c.roi_pct >= 0 ? "+" : "") + c.roi_pct.toFixed(1) + "% от маржи." : "."));

  if (c.lev > 3) {
    L.push("2) Где была ошибка. Плечо " + c.lev.toFixed(0) + "x — выше рабочего диапазона до 3x. " +
      "При таком плече цена должна уйти на " + (100 / c.lev).toFixed(1) + "%, чтобы забрать всю маржу, " +
      "и обычная волатильность съедает залог быстрее, чем вы успеваете принять решение.");
  } else if (!win) {
    L.push("2) Где была ошибка. Минус при умеренном плече — это не ошибка исполнения, а цена входа: " +
      "уровень не держал. По риск-рамке на следующий раз уровень входа стоит выбирать заранее, до сделки.");
  } else {
    L.push("2) Где всё было правильно. Плечо " + c.lev.toFixed(0) + "x в рабочем диапазоне, " +
      "маржа " + c.margin.toFixed(0) + " баллов, движение в пределах обычного. Решение по риску было принято до входа.");
  }

  const stopGap = Math.abs(c.recommended_stop - c.entry) / c.entry * 100;
  const takeGap = Math.abs(c.recommended_take - c.entry) / c.entry * 100;
  L.push("3) Уровни на следующий раз. По риск-рамке 5% депозита защитный уровень стоит на " +
    c.recommended_stop.toFixed(4) + " (это " + stopGap.toFixed(2) + "% от входа, риск " +
    (c.risk_margin ? c.risk_margin.toFixed(2) : "—") + " баллов маржи), рабочая цель — " +
    c.recommended_take.toFixed(4) + " (" + takeGap.toFixed(2) + "% от входа).");
  if (c.stop_pct != null) {
    const userRisk = Math.abs(c.user_stop - c.entry) / c.entry * c.lev * c.margin;
    L.push("Ваш стоп -" + c.stop_pct.toFixed(2) + "% (" + c.user_stop.toFixed(4) + ") — это риск " +
      userRisk.toFixed(2) + " баллов маржи, " + (userRisk <= c.risk_margin * 1.0001 ? "в пределах рамки 5%." : "выше рамки 5%."));
  }
  if (c.take_pct != null) {
    const rr = c.stop_pct ? (c.take_pct / c.stop_pct).toFixed(2) : "—";
    L.push("Ваша цель +" + c.take_pct.toFixed(2) + "% (" + c.user_take.toFixed(4) + "), соотношение цель/стоп = " + rr + "R.");
  }
  if (c.liq) {
    L.push("Ликвидация при " + c.lev.toFixed(0) + "x — " + c.liq.toFixed(4) + ", это " +
      Math.abs(c.liq_distance_pct).toFixed(1) + "% от входа " + (c.side === "short" ? "вверх" : "вниз") + ". " +
      (c.stop_beyond_liq
        ? "Защитный уровень по рамке оказался за ликвидацией — при таком плече рамку надо сузить."
        : "Защитный уровень стоит до ликвидации, то есть срабатывает первым."));
  }

  L.push("4) Что повторяемо. " + (win
    ? "Плюс получен на рамке, которую можно повторить: те же плечо, размер и уровни. Но один удачный вход — это ещё не система: повторяемость показывает серия, а не одна сделка."
    : "Минус — это не ошибка, а информация: без заранее записанного уровня выхода результат определяет рынок, а не ваше решение. Следующий вход сделайте с тем же размером и заранее записанным уровнем — разница видна сразу."));
  return L.join("\n\n");
}

// Модель может ответить отказом или пустотой — такой текст не берём.
function aiUsable(text) {
  if (!text) return false;
  const t = String(text).toLowerCase();
  const bad = ["railway agent", "вне моей области", "не буду", "не могу написать",
               "деплой", "сервис", "логи", "метрик", "конфигурац"];
  for (const b of bad) if (t.indexOf(b) >= 0) return false;
  return text.trim().length > 60;
}

function sseText(raw) {
  let out = "";
  let finalText = "";
  const lines = String(raw || "").split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const obj = JSON.parse(payload);
      // формат Railway Cloud Agent: chunk.text / completed.result.text
      if (obj.type === "chunk" && typeof obj.text === "string") out += obj.text;
      if (obj.type === "completed" && obj.result && typeof obj.result.text === "string") finalText = obj.result.text;
      if (obj.type === "step_finish" && obj.step && typeof obj.step.text === "string" && obj.step.text) finalText = obj.step.text;
      // классический OpenAI-совместимый формат
      const choices = obj.choices || [];
      for (const ch of choices) {
        const d = ch.delta || {};
        if (typeof d.content === "string") out += d.content;
        else if (typeof ch.text === "string") out += ch.text;
      }
      if (!choices.length && typeof obj.content === "string") out += obj.content;
      if (!choices.length && typeof obj.text === "string") out += obj.text;
    } catch (e) {}
  }
  out = out.trim();
  if (finalText.trim()) return finalText.trim();
  return out;
}

function askModel(prompt) {
  const c = aiCfg();
  if (!c.token || !c.project || !c.env) return Promise.resolve({ ok: false, error: "ИИ-слой не настроен." });
  const body = JSON.stringify({
    projectId: c.project, environmentId: c.env,
    message: prompt, model: c.model,
  });
  return new Promise(function (resolve) {
    const req = require("https").request(AI_URL, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + c.token,
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "User-Agent": "ds-site/1.0",
      },
    }, function (res) {
      let raw = "";
      res.on("data", function (d) { raw += d; });
      res.on("end", function () {
        const text = sseText(raw);
        if (!text) return resolve({ ok: false, error: "ИИ вернул пустой ответ (HTTP " + res.statusCode + ")." });
        resolve({ ok: true, text: text });
      });
    });
    req.on("error", function (e) { resolve({ ok: false, error: "ИИ недоступен: " + String(e).slice(0, 120) }); });
    req.setTimeout(180000, function () { req.destroy(new Error("timeout")); });
    req.write(body);
    req.end();
  });
}

function handleAiReview(req, res) {
  let body = "";
  req.on("data", function (c) { body += c; if (body.length > 100000) req.destroy(); });
  req.on("end", function () {
    let t = {};
    try { t = JSON.parse(body || "{}"); } catch (e) { t = {}; }
    // Доступ в комнату: подпись Telegram + живая проверка у бота.
    checkRoomAccess(t.initData).then(function (acc) {
      if (!acc.ok) {
        res.writeHead(403, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        res.end(JSON.stringify({ ok: false, error: "Нужен доступ в приватную комнату: купите разборы или активируйте промокод.", reason: acc.reason }));
        return;
      }
      const uid = String(acc.uid || "0");
      const q = quotaState(uid);
      if (q.requests >= q.maxRequests) {
        res.writeHead(429, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        res.end(JSON.stringify({ ok: false, error: "Лимит ИИ-разборов на сегодня исчерпан (" + q.maxRequests + ")." }));
        return;
      }
      // Списываем один разбор у бота (счётчик тарифа и дневной потолок).
      botRoom("/api/room/use", { uid: uid }).then(function (use) {
        if (!use || !use.ok) {
          const msg = (use && use.reason === "daily_limit")
            ? "Дневной лимит разборов по вашему тарифу исчерпан. Завтра продолжим."
            : "Разборы по вашему тарифу закончились. Продлите доступ командой /room.";
          res.writeHead(403, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
          res.end(JSON.stringify({ ok: false, error: msg, reason: (use && use.reason) || "no_reviews" }));
          return;
        }
        const c = computeTrade(t);
        const numbers = numbersText(c);
        const base = ruleReview(c);
        askModel(AI_PROMPT.replace("{D}", JSON.stringify(c, null, 1))).then(function (r) {
          let text = base;
          let extra = "";
          if (r.ok && aiUsable(r.text)) {
            extra = r.text.trim();
            quotaAdd(uid, Math.max(1, Math.floor(extra.length / 4)));
          }
          const st = quotaState(uid);
          res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
          res.end(JSON.stringify({
            ok: true, numbers: numbers, text: text, extra: extra,
            source: extra ? "rules+ai" : "rules",
            room: { tariff: acc.tariff, until: acc.until, reviews_left: use.reviews_left, per_day: use.per_day },
            quota: { requests: st.requests, max_requests: st.maxRequests, tokens: st.tokens, max_tokens: st.maxTokens },
          }));
        });
      });
    });
  });
}


const server = http.createServer(function (req, res) {
  if (req.method === "GET" && req.url.indexOf("/health") === 0) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ts: Date.now() }));
    return;
  }
  if (req.method === "POST" && req.url.indexOf("/api/room/access") === 0) {
    let b = "";
    req.on("data", function (c) { b += c; if (b.length > 100000) req.destroy(); });
    req.on("end", function () {
      let t = {};
      try { t = JSON.parse(b || "{}"); } catch (e) { t = {}; }
      checkRoomAccess(t.initData).then(function (acc) {
        if (!acc.ok) {
          res.writeHead(403, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
          res.end(JSON.stringify({ ok: false, error: "Нужен доступ в приватную комнату: купите разборы или активируйте промокод.", reason: acc.reason }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, tariff: acc.tariff, until: acc.until,
          reviews_left: acc.reviews_left, per_day: acc.per_day, unlimited: acc.unlimited }));
      });
    });
    return;
  }
  if (req.method === "GET" && req.url.indexOf("/api/price") === 0) {
    const u = new URL(req.url, "http://x");
    const sym = u.searchParams.get("sym") || u.searchParams.get("symbol") || "";
    getPrice(sym).then(function (v) {
      if (!v) { res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false })); return; }
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, sym: String(sym).toUpperCase(), price: v, ts: Date.now() }));
    }).catch(function () {
      res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false }));
    });
    return;
  }
  if (req.method === "GET" && req.url.indexOf("/api/tiles") === 0) {
    const u = new URL(req.url, "http://x");
    let syms = String(u.searchParams.get("syms") || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
    if (!syms.length) syms = DEFAULT_TILES.slice();
    getTiles(syms.slice(0, 30)).then(function (data) {
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, tiles: data, ts: Date.now() }));
    }).catch(function () {
      res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false }));
    });
    return;
  }
  if (req.method === "GET" && req.url.indexOf("/api/chart") === 0) {
    const u = new URL(req.url, "http://x");
    const sym = u.searchParams.get("sym") || u.searchParams.get("symbol") || "";
    const limit = Math.max(10, Math.min(300, parseInt(u.searchParams.get("limit") || "90", 10) || 90));
    const interval = (u.searchParams.get("interval") || "1m").replace(/[^a-z0-9]/gi, "") || "1m";
    getCandles(sym, limit, interval).then(function (candles) {
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, sym: String(sym).toUpperCase(), interval: interval, candles: candles, ts: Date.now() }));
    }).catch(function () {
      res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false }));
    });
    return;
  }
  if (req.method === "POST" && req.url.indexOf("/api/ai-review") === 0) { handleAiReview(req, res); return; }
  if (req.method === "POST" && req.url.indexOf("/callback/vk") === 0) {
    let body = "";
    req.on("data", function (c) { body += c; if (body.length > 1000000) req.destroy(); });
    req.on("end", function () {
      const secret = req.headers["x-vk-secret"] || "";
      if (SECRET && secret !== SECRET) {
        log("callback: неверный секрет");
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("forbidden");
        return;
      }
      let data = {};
      try { data = JSON.parse(body || "{}"); } catch (e) { data = { raw: body.slice(0, 500) }; }
      if (data.type === "confirmation") {
        log("callback: confirmation group_id=" + data.group_id);
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("ok");
        return;
      }
      log("callback: событие " + (data.type || "?") + " " + JSON.stringify(data).slice(0, 300));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  if (req.method === "GET" && req.url.indexOf("/vk/callback/log") === 0) {
    try {
      const txt = fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf-8") : "";
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(txt.slice(-5000));
    } catch (e) { res.writeHead(500); res.end("err"); }
    return;
  }
  serveFile(req, res);
});

server.listen(PORT, "0.0.0.0", function () { log("ds-site server on port " + PORT); });