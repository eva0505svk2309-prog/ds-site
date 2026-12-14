const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 8080;
const ROOT = process.cwd();
const SECRET = (process.env.VK_CALLBACK_SECRET || "").trim();
const LOG = process.env.VK_LOG_PATH || "/data/vk_callback.log";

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

async function getPrice(sym) {
  let code = String(sym || "").toUpperCase();
  if (!code) return null;
  if (code === "FX") code = "EURUSD";
  const now = Date.now();
  if (priceCache[code] && now - priceCache[code].t < PRICE_TTL) return priceCache[code].v;
  let v = null;
  try {
    if (code === "EURUSD") {
      const d = await fetchJson("https://api.coinbase.com/v2/exchange-rates?currency=EUR");
      const r = parseFloat(d.data.rates.USD);
      if (r > 0) v = 1 / r;
    } else {
      const d = await fetchJson("https://data-api.binance.vision/api/v3/ticker/price?symbol=" + code);
      const p = parseFloat(d.price);
      if (p > 0) v = p;
    }
  } catch (e) { v = null; }
  if (v) priceCache[code] = { t: now, v: v };
  return v;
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

const server = http.createServer(function (req, res) {
  if (req.method === "GET" && req.url.indexOf("/health") === 0) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ts: Date.now() }));
    return;
  }
  if (req.method === "GET" && req.url.indexOf("/api/price") === 0) {
    const u = new URL(req.url, "http://x");
    const sym = u.searchParams.get("sym") || "";
    getPrice(sym).then(function (v) {
      if (!v) { res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false })); return; }
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, sym: String(sym).toUpperCase(), price: v, ts: Date.now() }));
    }).catch(function () {
      res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: false }));
    });
    return;
  }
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