// bot.js — MTProto Proxy Seller Bot (lifetime tariff)
require("dotenv").config();

const path          = require("path");
const crypto        = require("crypto");
const fs            = require("fs");
const http          = require("http");
const fsp           = fs.promises;
const { execFile }  = require("child_process");
const Database      = require("better-sqlite3");
const QRCode        = require("qrcode");
const E             = require("./emojis.js");

/* ═══════════════════════════════════════════════════════════════════════════
   CONFIG
   ═══════════════════════════════════════════════════════════════════════════ */
const TOKEN              = process.env.TELEGRAM_BOT_TOKEN        || "";
const ADMIN_ID           = Number(process.env.ADMIN_TELEGRAM_ID  || 0);
const DB_FILE            = process.env.SQLITE_PATH               || path.join(__dirname, "bot.db");

// ---- MTG / прокси
const PROXY_HOST         = process.env.PROXY_HOST                || ""; // IP / домен VPS, который видят пользователи
const PROXY_PORT         = Number(process.env.PROXY_PORT         || 443);
const MTG_CONTAINER      = process.env.MTG_CONTAINER             || "mtproto-proxy";
const MTG_CONFIG_PATH    = process.env.MTG_CONFIG_PATH           || "/opt/mtg/config.toml";
const MTG_FAKE_TLS_HOST  = process.env.MTG_FAKE_TLS_HOST         || "www.google.com";

// ---- FreeKassa
const FK_SHOP_ID         = process.env.FK_SHOP_ID                || "";
const FK_SECRET1         = process.env.FK_SECRET1                || ""; // для формирования SIGN ссылки
const FK_SECRET2         = process.env.FK_SECRET2                || ""; // для проверки webhook
const FK_CURRENCY        = process.env.FK_CURRENCY               || "RUB";

// ---- CryptoBot
const CRYPTOBOT_TOKEN    = process.env.CRYPTOBOT_TOKEN           || "";
const CRYPTOBOT_API      = process.env.CRYPTOBOT_API             || "https://pay.crypt.bot/api";
const CRYPTO_ASSET       = process.env.CRYPTO_ASSET              || "USDT";
const CRYPTO_USDT_RATE   = Number(process.env.CRYPTO_USDT_RATE   || 95); // ₽ за 1 USDT
const CRYPTO_INVOICE_TTL = Number(process.env.CRYPTO_INVOICE_TTL || 3600);

// ---- HTTP Webhook server
const PORT               = Number(process.env.PORT               || 3000);
const PUBLIC_URL         = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");

// ---- Настройки по умолчанию (цена хранится в БД, это fallback)
const DEFAULT_PRICE_RUB  = Number(process.env.DEFAULT_PRICE_RUB  || 499);

// ---- Проверки
if (!TOKEN)       { console.error("[FATAL] TELEGRAM_BOT_TOKEN не задан"); process.exit(1); }
if (!ADMIN_ID)    { console.error("[FATAL] ADMIN_TELEGRAM_ID не задан"); process.exit(1); }
if (!PROXY_HOST)  { console.error("[FATAL] PROXY_HOST не задан"); process.exit(1); }

/* ═══════════════════════════════════════════════════════════════════════════
   БАЗА ДАННЫХ
   ═══════════════════════════════════════════════════════════════════════════ */
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY,      -- telegram id
  username     TEXT,
  first_name   TEXT,
  is_banned    INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS proxies (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  secret       TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS payments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  method       TEXT NOT NULL,            -- 'freekassa' | 'cryptobot'
  ext_id       TEXT,                     -- order_id / invoice_id
  amount_rub   REAL NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | paid | failed
  created_at   INTEGER NOT NULL,
  paid_at      INTEGER
);

CREATE TABLE IF NOT EXISTS settings (
  key          TEXT PRIMARY KEY,
  value        TEXT
);

CREATE INDEX IF NOT EXISTS idx_proxies_user ON proxies(user_id);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
CREATE INDEX IF NOT EXISTS idx_payments_ext ON payments(ext_id);
`);

// Инициализация настроек
function setSetting(key, value) {
  db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
}
function getSetting(key, fallback = null) {
  const r = db.prepare(`SELECT value FROM settings WHERE key=?`).get(key);
  return r ? r.value : fallback;
}
if (getSetting("price_rub") === null) setSetting("price_rub", DEFAULT_PRICE_RUB);
if (getSetting("welcome_text") === null) {
  setSetting("welcome_text",
    "Добро пожаловать! Здесь вы можете приобрести персональный MTProto-прокси " +
    "для обхода блокировок Telegram. Оплата один раз — прокси ваш навсегда.");
}

/* ═══════════════════════════════════════════════════════════════════════════
   УТИЛИТЫ
   ═══════════════════════════════════════════════════════════════════════════ */
const now = () => Math.floor(Date.now() / 1000);

function em(emoji, emojiKey) {
  if (!emojiKey || !E[emojiKey]) return emoji;
  return `<tg-emoji emoji-id="${E[emojiKey]}">${emoji}</tg-emoji>`;
}

function btn(text, cbOrUrl, isUrl = false) {
  const b = { text };
  if (isUrl) b.url = cbOrUrl;
  else       b.callback_data = cbOrUrl;
  return b;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function fmtDate(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  const pad = n => String(n).padStart(2, "0");
  return `${pad(d.getDate())}.${pad(d.getMonth()+1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function price() { return Number(getSetting("price_rub", DEFAULT_PRICE_RUB)); }

/* ═══════════════════════════════════════════════════════════════════════════
   TELEGRAM BOT API (нативный, без библиотек)
   ═══════════════════════════════════════════════════════════════════════════ */
const TG_API = `https://api.telegram.org/bot${TOKEN}`;

async function tg(method, body = {}) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    console.error(`[TG ${method}]`, data.description || data);
  }
  return data;
}

async function tgSendPhoto(chatId, buffer, caption, replyMarkup) {
  const boundary = "----mtgbot" + crypto.randomBytes(8).toString("hex");
  const CRLF = "\r\n";
  const parts = [];

  const push = (s) => parts.push(Buffer.from(s, "utf8"));

  push(`--${boundary}${CRLF}Content-Disposition: form-data; name="chat_id"${CRLF}${CRLF}${chatId}${CRLF}`);
  if (caption) {
    push(`--${boundary}${CRLF}Content-Disposition: form-data; name="caption"${CRLF}${CRLF}${caption}${CRLF}`);
    push(`--${boundary}${CRLF}Content-Disposition: form-data; name="parse_mode"${CRLF}${CRLF}HTML${CRLF}`);
  }
  if (replyMarkup) {
    push(`--${boundary}${CRLF}Content-Disposition: form-data; name="reply_markup"${CRLF}${CRLF}${JSON.stringify(replyMarkup)}${CRLF}`);
  }
  push(`--${boundary}${CRLF}Content-Disposition: form-data; name="photo"; filename="qr.png"${CRLF}Content-Type: image/png${CRLF}${CRLF}`);
  parts.push(buffer);
  push(`${CRLF}--${boundary}--${CRLF}`);

  const body = Buffer.concat(parts);
  const res = await fetch(`${TG_API}/sendPhoto`, {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body,
  });
  return res.json().catch(() => ({}));
}

const sendMessage = (chatId, text, kb) =>
  tg("sendMessage", {
    chat_id: chatId, text, parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: kb ? { inline_keyboard: kb } : undefined,
  });

const editMessage = (chatId, messageId, text, kb) =>
  tg("editMessageText", {
    chat_id: chatId, message_id: messageId, text, parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: kb ? { inline_keyboard: kb } : undefined,
  });

const answerCb = (id, text = "", alert = false) =>
  tg("answerCallbackQuery", { callback_query_id: id, text, show_alert: alert });

/* ═══════════════════════════════════════════════════════════════════════════
   MTPROTO SECRETS (mtg:2)
   ═══════════════════════════════════════════════════════════════════════════ */
/**
 * Генерация секрета Faketls формата: "ee" + 32 байта hex + hex(host)
 * Пример: ee<32byte-hex><www.google.com-hex>
 */
function generateSecret(host = MTG_FAKE_TLS_HOST) {
  const rnd = crypto.randomBytes(16).toString("hex");
  const hostHex = Buffer.from(host, "utf8").toString("hex");
  return `ee${rnd}${hostHex}`;
}

/**
 * Формирование tg://proxy ссылки.
 * tg://proxy?server=HOST&port=PORT&secret=SECRET
 */
function proxyLink(secret) {
  const base = `server=${encodeURIComponent(PROXY_HOST)}&port=${PROXY_PORT}&secret=${secret}`;
  return {
    tg:    `tg://proxy?${base}`,
    https: `https://t.me/proxy?${base}`,
  };
}

/**
 * Rewrite config.toml. mtg v2 принимает конфиг вида:
 *   secret = "ee..."             # основной секрет (обязателен)
 *   bind-to = "0.0.0.0:443"
 *   [network]
 *     prefer-ip = "prefer-ipv4"
 *   ...
 *
 * Для мульти-секретов используем поле `multiplex-per-connection` + массив
 * secrets через отдельный простой синтаксис. mtg v2 в production-режиме
 * читает секреты из отдельных строк `secret`. Реализуем как массив — один
 * первичный + дополнительные в виде комментариев/перезапускаемой конфигурации.
 *
 * ВНИМАНИЕ: mtg:2 официально поддерживает ОДИН secret per config.
 * Для мультисекретного режима пользуемся альтернативой — флагом запуска:
 *   mtg run /config.toml
 * и передачей дополнительных секретов через ENV MTG_SECRETS="s1,s2,s3",
 * которое наш bash-скрипт start.sh превращает в последовательность
 * -s s1 -s s2 ... Однако более чистый путь — поднять несколько процессов.
 *
 * Наиболее надёжное решение: хранить все секреты в файле /opt/mtg/secrets.list
 * и перезапускать контейнер mtg с `simple-run` по массиву секретов.
 * mtg 2.x поддерживает multi-secret через повторение -s (из мануала).
 */
async function writeSecretsFile() {
  const rows = db.prepare(`
    SELECT p.secret FROM proxies p
    JOIN users u ON u.id = p.user_id
    WHERE p.active = 1 AND u.is_banned = 0
  `).all();
  const list = rows.map(r => r.secret).join("\n") + "\n";
  const dir  = path.dirname(MTG_CONFIG_PATH);
  const file = path.join(dir, "secrets.list");
  await fsp.mkdir(dir, { recursive: true });   // создаём /opt/mtg если нет
  await fsp.writeFile(file, list, "utf8");
  return { file, count: rows.length };
}

function execFileP(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; return reject(err); }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Перезапуск mtg-контейнера. Контейнер должен быть запущен скриптом-обёрткой
 * (см. инструкцию в конце — start-mtg.sh), который читает secrets.list и
 * стартует mtg с набором `-s` параметров.
 */
async function reloadMtg() {
  try {
    const { count } = await writeSecretsFile();
    await execFileP("docker", ["restart", MTG_CONTAINER]);
    console.log(`[mtg] restarted, active secrets: ${count}`);
    return true;
  } catch (e) {
    console.error("[mtg] reload failed:", e.message);
    return false;
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   USER / PROXY ХЕЛПЕРЫ
   ═══════════════════════════════════════════════════════════════════════════ */
function upsertUser(u) {
  db.prepare(`
    INSERT INTO users(id, username, first_name, created_at)
    VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name
  `).run(u.id, u.username || "", u.first_name || "", now());
}

function getUser(id) {
  return db.prepare(`SELECT * FROM users WHERE id=?`).get(id);
}

function isBanned(id) {
  const u = getUser(id);
  return u && u.is_banned === 1;
}

function setBan(id, banned) {
  db.prepare(`UPDATE users SET is_banned=? WHERE id=?`).run(banned ? 1 : 0, id);
}

function getActiveProxy(userId) {
  return db.prepare(`SELECT * FROM proxies WHERE user_id=? AND active=1 ORDER BY id DESC LIMIT 1`)
           .get(userId);
}

async function issueProxy(userId) {
  const existing = getActiveProxy(userId);
  if (existing) return existing;
  const secret = generateSecret();
  const info = db.prepare(`INSERT INTO proxies(user_id, secret, created_at) VALUES(?,?,?)`)
                 .run(userId, secret, now());
  await reloadMtg();
  return db.prepare(`SELECT * FROM proxies WHERE id=?`).get(info.lastInsertRowid);
}

async function revokeProxy(userId) {
  const info = db.prepare(`UPDATE proxies SET active=0 WHERE user_id=? AND active=1`).run(userId);
  if (info.changes > 0) await reloadMtg();
  return info.changes;
}

/* ═══════════════════════════════════════════════════════════════════════════
   FREEKASSA
   ═══════════════════════════════════════════════════════════════════════════ */
function fkBuildPayUrl(orderId, amountRub, userId) {
  // SIGN = md5(shop_id:amount:secret1:currency:order_id)
  const sign = crypto.createHash("md5")
    .update(`${FK_SHOP_ID}:${Number(amountRub).toFixed(2)}:${FK_SECRET1}:${FK_CURRENCY}:${orderId}`)
    .digest("hex");
  const q = new URLSearchParams({
    m: FK_SHOP_ID,
    oa: Number(amountRub).toFixed(2),
    currency: FK_CURRENCY,
    o: orderId,
    s: sign,
    us_uid: String(userId),
  });
  return `https://pay.freekassa.ru/?${q.toString()}`;
}

function fkValidateWebhook(p) {
  const sign = String(p.SIGN || "").toLowerCase();
  const mid  = String(p.MERCHANT_ID || "");
  const amt  = String(p.AMOUNT || "");
  const oid  = String(p.MERCHANT_ORDER_ID || "");
  if (!sign || !mid || !amt || !oid) return false;
  const expected = crypto.createHash("md5")
    .update(`${mid}:${amt}:${FK_SECRET2}:${oid}`)
    .digest("hex").toLowerCase();
  return expected === sign;
}

async function createFkPayment(userId) {
  if (!FK_SHOP_ID || !FK_SECRET1) throw new Error("FreeKassa не настроена");
  const amount = price();
  const orderId = `mtg-${userId}-${now()}-${crypto.randomBytes(3).toString("hex")}`;
  db.prepare(`INSERT INTO payments(user_id,method,ext_id,amount_rub,status,created_at)
              VALUES(?,?,?,?,?,?)`)
    .run(userId, "freekassa", orderId, amount, "pending", now());
  return { url: fkBuildPayUrl(orderId, amount, userId), orderId, amount };
}

/* ═══════════════════════════════════════════════════════════════════════════
   CRYPTOBOT
   ═══════════════════════════════════════════════════════════════════════════ */
async function cryptoApi(method, body) {
  const res = await fetch(`${CRYPTOBOT_API}/${method}`, {
    method: "POST",
    headers: { "Crypto-Pay-API-Token": CRYPTOBOT_TOKEN, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`CryptoBot ${method}: ${JSON.stringify(data)}`);
  return data.result;
}

async function createCryptoPayment(userId) {
  if (!CRYPTOBOT_TOKEN) throw new Error("CryptoBot не настроен");
  const amountRub  = price();
  const amountAsset = +(amountRub / CRYPTO_USDT_RATE).toFixed(2);
  const inv = await cryptoApi("createInvoice", {
    asset: CRYPTO_ASSET,
    amount: String(amountAsset),
    description: `MTProto Proxy — навсегда (${amountRub} ₽)`,
    expires_in: CRYPTO_INVOICE_TTL,
    payload: String(userId),
  });
  db.prepare(`INSERT INTO payments(user_id,method,ext_id,amount_rub,status,created_at)
              VALUES(?,?,?,?,?,?)`)
    .run(userId, "cryptobot", String(inv.invoice_id), amountRub, "pending", now());
  return { url: inv.pay_url || inv.bot_invoice_url, invoiceId: inv.invoice_id, amount: amountRub };
}

/* ═══════════════════════════════════════════════════════════════════════════
   ОБРАБОТКА УСПЕШНОЙ ОПЛАТЫ
   ═══════════════════════════════════════════════════════════════════════════ */
async function markPaidAndIssue({ method, extId, userId }) {
  const row = db.prepare(`SELECT * FROM payments WHERE method=? AND ext_id=?`)
                .get(method, String(extId));
  if (!row) { console.warn("[pay] unknown", method, extId); return; }
  if (row.status === "paid") return;

  db.prepare(`UPDATE payments SET status='paid', paid_at=? WHERE id=?`).run(now(), row.id);

  const uid = userId || row.user_id;
  const proxy = await issueProxy(uid);

  const links = proxyLink(proxy.secret);
  const qrBuf = await QRCode.toBuffer(links.tg, { width: 512, margin: 2 });
  const caption =
    `${em("🎉","celebrate")} <b>Оплата получена! Ваш персональный MTProto-прокси готов.</b>\n\n` +
    `${em("📡","link")} <b>Сервер:</b> <code>${escapeHtml(PROXY_HOST)}</code>\n` +
    `${em("🔢","code")} <b>Порт:</b> <code>${PROXY_PORT}</code>\n` +
    `${em("🔑","lockClosed")} <b>Секрет:</b> <code>${proxy.secret}</code>\n\n` +
    `${em("👉","rightArrow")} <a href="${links.tg}">Подключиться одним тапом</a>\n` +
    `${em("🌐","link")} <a href="${links.https}">Открыть через t.me</a>\n\n` +
    `${em("ℹ️","info")} Подписка <b>бессрочная</b>. Ссылкой никому не делитесь.`;

  const kb = [
    [btn("📱 Открыть в Telegram", links.tg, true)],
    [btn("🏠 В главное меню", "menu")],
  ];
  await tgSendPhoto(uid, qrBuf, caption, { inline_keyboard: kb });

  // Уведомление админа
  if (ADMIN_ID) {
    const u = getUser(uid) || {};
    sendMessage(ADMIN_ID,
      `${em("💰","receiveMoney")} <b>Новая оплата</b>\n` +
      `Пользователь: <a href="tg://user?id=${uid}">${escapeHtml(u.first_name||uid)}</a> (<code>${uid}</code>)\n` +
      `Метод: <b>${row.method}</b>\n` +
      `Сумма: <b>${row.amount_rub} ₽</b>`);
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   UI — МЕНЮ
   ═══════════════════════════════════════════════════════════════════════════ */
function mainMenuText(userId) {
  const p = getActiveProxy(userId);
  const welcome = getSetting("welcome_text", "");
  let status;
  if (p) {
    status = `${em("✅","check")} <b>У вас есть активный прокси</b>\n` +
             `${em("📅","calendar")} Выдан: ${fmtDate(p.created_at)}`;
  } else {
    status = `${em("🛒","buy")} <b>У вас пока нет прокси.</b> Купите его ниже — всего <b>${price()} ₽</b> навсегда.`;
  }
  return `${em("🤖","bot")} <b>MTProto Proxy Bot</b>\n\n${escapeHtml(welcome)}\n\n${status}`;
}

function mainMenuKb(userId) {
  const p = getActiveProxy(userId);
  const kb = [];
  if (p) {
    kb.push([btn(`${E.link ? "🔗" : "🔗"} Мой прокси`, "my_proxy")]);
  } else {
    kb.push([btn(`🛒 Купить прокси — ${price()} ₽`, "buy")]);
  }
  kb.push([btn("ℹ️ Инструкция", "help")]);
  if (userId === ADMIN_ID) {
    kb.push([btn("⚙️ Админ-панель", "admin")]);
  }
  return kb;
}

async function showMainMenu(chatId, userId, messageId) {
  const text = mainMenuText(userId);
  const kb   = mainMenuKb(userId);
  if (messageId) return editMessage(chatId, messageId, text, kb);
  return sendMessage(chatId, text, kb);
}

/* ═══════════════════════════════════════════════════════════════════════════
   UI — ПОКУПКА
   ═══════════════════════════════════════════════════════════════════════════ */
async function showBuy(chatId, userId, messageId) {
  const text =
    `${em("🛒","buy")} <b>Покупка MTProto-прокси</b>\n\n` +
    `${em("🏷","tag")} Стоимость: <b>${price()} ₽</b>\n` +
    `${em("⏳","clock")} Срок действия: <b>Навсегда</b>\n` +
    `${em("🔒","lockClosed")} Персональный секрет, только для вас.\n\n` +
    `Выберите способ оплаты:`;
  const kb = [
    [btn("💳 Картой (FreeKassa)", "pay_fk")],
    [btn("🪙 CryptoBot (USDT)",   "pay_crypto")],
    [btn("◀ Назад",              "menu")],
  ];
  return editMessage(chatId, messageId, text, kb);
}

async function handlePayFk(chatId, userId, messageId) {
  try {
    const p = await createFkPayment(userId);
    const text =
      `${em("💳","money")} <b>Оплата через FreeKassa</b>\n\n` +
      `Сумма: <b>${p.amount} ₽</b>\n` +
      `Заказ: <code>${p.orderId}</code>\n\n` +
      `Нажмите кнопку ниже, чтобы перейти к оплате. После успешной оплаты ` +
      `прокси будет выдан автоматически.`;
    const kb = [
      [btn("💳 Оплатить", p.url, true)],
      [btn("◀ Отмена", "buy")],
    ];
    return editMessage(chatId, messageId, text, kb);
  } catch (e) {
    return editMessage(chatId, messageId,
      `${em("❌","cross")} <b>Ошибка:</b> ${escapeHtml(e.message)}`,
      [[btn("◀ Назад", "buy")]]);
  }
}

async function handlePayCrypto(chatId, userId, messageId) {
  try {
    const p = await createCryptoPayment(userId);
    const text =
      `${em("🪙","crypto")} <b>Оплата через CryptoBot</b>\n\n` +
      `Сумма: <b>${p.amount} ₽</b> (~${(p.amount/CRYPTO_USDT_RATE).toFixed(2)} ${CRYPTO_ASSET})\n` +
      `Инвойс: <code>${p.invoiceId}</code>\n\n` +
      `Нажмите «Оплатить» — вас перебросит в @CryptoBot. После оплаты прокси выдастся автоматически.`;
    const kb = [
      [btn("🪙 Оплатить", p.url, true)],
      [btn("◀ Отмена", "buy")],
    ];
    return editMessage(chatId, messageId, text, kb);
  } catch (e) {
    return editMessage(chatId, messageId,
      `${em("❌","cross")} <b>Ошибка:</b> ${escapeHtml(e.message)}`,
      [[btn("◀ Назад", "buy")]]);
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   UI — «МОЙ ПРОКСИ»
   ═══════════════════════════════════════════════════════════════════════════ */
async function showMyProxy(chatId, userId, messageId) {
  const p = getActiveProxy(userId);
  if (!p) {
    return editMessage(chatId, messageId,
      `${em("ℹ️","info")} У вас пока нет активного прокси.`,
      [[btn("🛒 Купить", "buy")], [btn("◀ Назад", "menu")]]);
  }
  const links = proxyLink(p.secret);
  const text =
    `${em("🔗","link")} <b>Ваш MTProto-прокси</b>\n\n` +
    `${em("📡","link")} <b>Сервер:</b> <code>${escapeHtml(PROXY_HOST)}</code>\n` +
    `${em("🔢","code")} <b>Порт:</b> <code>${PROXY_PORT}</code>\n` +
    `${em("🔑","lockClosed")} <b>Секрет:</b> <code>${p.secret}</code>\n\n` +
    `${em("📅","calendar")} Выдан: ${fmtDate(p.created_at)}\n\n` +
    `${em("👉","rightArrow")} <a href="${links.tg}">Подключиться одним тапом</a>`;
  const kb = [
    [btn("📱 Открыть в Telegram", links.tg, true)],
    [btn("🖼 Показать QR-код", "qr")],
    [btn("◀ Назад", "menu")],
  ];
  return editMessage(chatId, messageId, text, kb);
}

async function sendQr(chatId, userId) {
  const p = getActiveProxy(userId);
  if (!p) return;
  const links = proxyLink(p.secret);
  const buf = await QRCode.toBuffer(links.tg, { width: 512, margin: 2 });
  await tgSendPhoto(chatId, buf,
    `${em("🖼","media")} QR-код для подключения`,
    { inline_keyboard: [[btn("📱 Открыть", links.tg, true)]] });
}

/* ═══════════════════════════════════════════════════════════════════════════
   UI — HELP
   ═══════════════════════════════════════════════════════════════════════════ */
async function showHelp(chatId, messageId) {
  const text =
    `${em("ℹ️","info")} <b>Как пользоваться</b>\n\n` +
    `1) Купите прокси в главном меню.\n` +
    `2) После оплаты получите ссылку <code>tg://proxy?...</code> и QR-код.\n` +
    `3) Нажмите «Открыть в Telegram» — настройки применятся автоматически.\n\n` +
    `${em("🔒","lockClosed")} Секрет уникален, его можно использовать на нескольких устройствах, ` +
    `но не делитесь им с чужими людьми.\n\n` +
    `${em("📞","bot")} Вопросы — пишите администратору.`;
  const kb = [[btn("◀ Назад", "menu")]];
  return editMessage(chatId, messageId, text, kb);
}

/* ═══════════════════════════════════════════════════════════════════════════
   АДМИН-ПАНЕЛЬ
   ═══════════════════════════════════════════════════════════════════════════ */
const adminState = new Map(); // userId -> { action, ... }

function isAdmin(id) { return id === ADMIN_ID; }

function adminStats() {
  const totalUsers   = db.prepare(`SELECT COUNT(*) c FROM users`).get().c;
  const bannedUsers  = db.prepare(`SELECT COUNT(*) c FROM users WHERE is_banned=1`).get().c;
  const activeProxies= db.prepare(`SELECT COUNT(*) c FROM proxies WHERE active=1`).get().c;
  const paid         = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount_rub),0) s FROM payments WHERE status='paid'`).get();
  const today0       = Math.floor(new Date().setHours(0,0,0,0)/1000);
  const todayPaid    = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount_rub),0) s FROM payments WHERE status='paid' AND paid_at>=?`).get(today0);
  return { totalUsers, bannedUsers, activeProxies, paid, todayPaid };
}

async function showAdmin(chatId, userId, messageId) {
  if (!isAdmin(userId)) return;
  const s = adminStats();
  const text =
    `${em("⚙️","settings")} <b>Админ-панель</b>\n\n` +
    `${em("👥","users")} Пользователей: <b>${s.totalUsers}</b> (заблокировано: ${s.bannedUsers})\n` +
    `${em("🔗","link")} Активных прокси: <b>${s.activeProxies}</b>\n` +
    `${em("💰","receiveMoney")} Оплат всего: <b>${s.paid.c}</b> на <b>${Number(s.paid.s).toFixed(2)} ₽</b>\n` +
    `${em("📅","calendar")} За сегодня: <b>${s.todayPaid.c}</b> на <b>${Number(s.todayPaid.s).toFixed(2)} ₽</b>\n\n` +
    `${em("🏷","tag")} Текущая цена: <b>${price()} ₽</b>`;
  const kb = [
    [btn(`<tg-emoji emoji-id="${E.tag}">🏷</tg-emoji> Изменить цену (${price()} ₽)`, "a_price")],
    [btn(`<tg-emoji emoji-id="${E.megaphone}">📣</tg-emoji> Рассылка`, "a_broadcast")],
    [btn(`<tg-emoji emoji-id="${E.ban}">🚫</tg-emoji> Бан / разбан`, "a_ban")],
    [btn(`<tg-emoji emoji-id="${E.gift}">🎁</tg-emoji> Выдать прокси пользователю`, "a_issue_proxy")],
    [btn(`<tg-emoji emoji-id="${E.loading}">🔄</tg-emoji> Перезапустить mtg`, "a_reload")],
    [btn(`<tg-emoji emoji-id="${E.write}">📝</tg-emoji> Изменить приветствие`, "a_welcome")],
    [btn(`◁ В меню`, "menu")],
  ];
  return editMessage(chatId, messageId, text, kb);
}

async function promptAdminInput(chatId, userId, messageId, action, promptText) {
  adminState.set(userId, { action });
  return editMessage(chatId, messageId,
    `${em("✍","write")} ${promptText}\n\n<i>Отправьте /cancel для отмены.</i>`,
    [[btn("◀ Отмена", "admin")]]);
}

async function handleAdminText(msg) {
  const uid = msg.from.id;
  const state = adminState.get(uid);
  if (!state) return false;

  const text = (msg.text || "").trim();
  if (text === "/cancel") {
    adminState.delete(uid);
    await sendMessage(uid, `${em("❌","cross")} Отменено.`);
    return true;
  }

  if (state.action === "price") {
    const v = Number(text);
    if (!Number.isFinite(v) || v <= 0) {
      await sendMessage(uid, `${em("❌","cross")} Некорректное число.`); return true;
    }
    setSetting("price_rub", v);
    adminState.delete(uid);
    await sendMessage(uid, `${em("✅","check")} Цена обновлена: <b>${v} ₽</b>`);
    return true;
  }

  if (state.action === "welcome") {
    setSetting("welcome_text", text);
    adminState.delete(uid);
    await sendMessage(uid, `${em("✅","check")} Приветствие обновлено.`);
    return true;
  }

  if (state.action === "broadcast") {
    adminState.delete(uid);
    const users = db.prepare(`SELECT id FROM users WHERE is_banned=0`).all();
    await sendMessage(uid, `${em("📣","megaphone")} Начинаю рассылку на ${users.length} пользователей…`);
    let ok = 0, fail = 0;
    for (const u of users) {
      const r = await tg("sendMessage", {
        chat_id: u.id, text, parse_mode: "HTML", disable_web_page_preview: true,
      });
      if (r.ok) ok++; else fail++;
      await new Promise(r => setTimeout(r, 40)); // лёгкий rate-limit
    }
    await sendMessage(uid, `${em("✅","check")} Готово: отправлено <b>${ok}</b>, ошибок <b>${fail}</b>.`);
    return true;
  }

  if (state.action === "ban") {
    const id = Number(text);
    if (!Number.isFinite(id)) {
      await sendMessage(uid, `${em("❌","cross")} Нужен Telegram ID (число).`); return true;
    }
    const u = getUser(id);
    if (!u) { await sendMessage(uid, `${em("❌","cross")} Пользователь не найден.`); adminState.delete(uid); return true; }
    const newState = u.is_banned ? 0 : 1;
    setBan(id, newState);
    if (newState === 1) {
      db.prepare(`UPDATE proxies SET active=0 WHERE user_id=?`).run(id);
      await reloadMtg();
    }
    adminState.delete(uid);
    await sendMessage(uid, newState
      ? `${em("🚫","ban")} Пользователь <code>${id}</code> заблокирован, прокси отозван.`
      : `${em("✅","unban")} Пользователь <code>${id}</code> разблокирован.`);
    return true;
  }

  if (state.action === "issue_proxy") {
    const id = Number(text);
    if (!Number.isFinite(id) || id <= 0) {
      await sendMessage(uid, `${em("❌","cross")} Нужен корректный Telegram ID (число).`); return true;
    }
    adminState.delete(uid);
    // Убеждаемся, что пользователь есть в БД (создаём заглушку если нет)
    const targetUser = getUser(id);
    if (!targetUser) {
      db.prepare(`INSERT OR IGNORE INTO users(id, username, first_name, created_at) VALUES(?,?,?,?)`)
        .run(id, "", "", now());
    }
    if (targetUser && targetUser.is_banned) {
      await sendMessage(uid, `${em("❌","cross")} Пользователь <code>${id}</code> заблокирован. Сначала разблокируйте.`);
      return true;
    }
    try {
      const existing = getActiveProxy(id);
      if (existing) {
        const links = proxyLink(existing.secret);
        await sendMessage(uid,
          `${em("ℹ️","info")} У пользователя <code>${id}</code> уже есть активный прокси.\n` +
          `${em("🔑","lockClosed")} Секрет: <code>${existing.secret}</code>\n` +
          `${em("🔗","link")} <a href="${links.tg}">tg://proxy</a>`);
        return true;
      }
      const proxy = await issueProxy(id);
      const links = proxyLink(proxy.secret);
      // Уведомляем самого пользователя
      const qrBuf = await QRCode.toBuffer(links.tg, { width: 512, margin: 2 });
      const caption =
        `${em("🎉","celebrate")} <b>Администратор выдал вам персональный MTProto-прокси!</b>\n\n` +
        `${em("📡","link")} <b>Сервер:</b> <code>${escapeHtml(PROXY_HOST)}</code>\n` +
        `${em("🔢","code")} <b>Порт:</b> <code>${PROXY_PORT}</code>\n` +
        `${em("🔑","lockClosed")} <b>Секрет:</b> <code>${proxy.secret}</code>\n\n` +
        `${em("👉","rightArrow")} <a href="${links.tg}">Подключиться одним тапом</a>\n\n` +
        `${em("ℹ️","info")} Подписка <b>бессрочная</b>. Ссылкой никому не делитесь.`;
      await tgSendPhoto(id, qrBuf, caption, {
        inline_keyboard: [[btn("📱 Открыть в Telegram", links.tg, true)], [btn("🏠 В главное меню", "menu")]],
      });
      // Подтверждение админу
      await sendMessage(uid,
        `${em("✅","check")} Прокси выдан пользователю <code>${id}</code>.\n` +
        `${em("🔑","lockClosed")} Секрет: <code>${proxy.secret}</code>\n` +
        `${em("🔗","link")} <a href="${links.tg}">tg://proxy</a>`);
    } catch (e) {
      await sendMessage(uid, `${em("❌","cross")} Ошибка: ${escapeHtml(e.message)}`);
    }
    return true;
  }

  return false;
}

/* ═══════════════════════════════════════════════════════════════════════════
   ROUTER — сообщения и callback
   ═══════════════════════════════════════════════════════════════════════════ */
async function handleMessage(msg) {
  if (!msg || !msg.from) return;
  const uid = msg.from.id;
  upsertUser(msg.from);
  if (isBanned(uid) && uid !== ADMIN_ID) {
    return sendMessage(uid, `${em("🚫","ban")} Вы заблокированы.`);
  }

  // Админские ожидания ввода
  if (isAdmin(uid) && adminState.has(uid)) {
    const handled = await handleAdminText(msg);
    if (handled) return;
  }

  const text = (msg.text || "").trim();
  if (text === "/start" || text === "/menu") {
    return showMainMenu(uid, uid);
  }
  if (text === "/help") {
    return sendMessage(uid,
      `${em("ℹ️","info")} Для покупки прокси используйте /start.`);
  }
  if (text === "/admin" && isAdmin(uid)) {
    const r = await sendMessage(uid, "…");
    if (r.ok) return showAdmin(uid, uid, r.result.message_id);
    return;
  }
  // fallback
  return showMainMenu(uid, uid);
}

async function handleCallback(cq) {
  const uid = cq.from.id;
  const chatId = cq.message.chat.id;
  const mid = cq.message.message_id;
  const data = cq.data || "";
  upsertUser(cq.from);

  if (isBanned(uid) && uid !== ADMIN_ID) {
    return answerCb(cq.id, "Вы заблокированы", true);
  }

  try {
    if (data === "menu")       { await showMainMenu(chatId, uid, mid); }
    else if (data === "buy")   { await showBuy(chatId, uid, mid); }
    else if (data === "pay_fk"){ await handlePayFk(chatId, uid, mid); }
    else if (data === "pay_crypto") { await handlePayCrypto(chatId, uid, mid); }
    else if (data === "my_proxy")   { await showMyProxy(chatId, uid, mid); }
    else if (data === "qr")         { await sendQr(chatId, uid); }
    else if (data === "help")       { await showHelp(chatId, mid); }
    else if (data === "admin" && isAdmin(uid))       { await showAdmin(chatId, uid, mid); }
    else if (data === "a_price" && isAdmin(uid))     { await promptAdminInput(chatId, uid, mid, "price",     "Введите новую цену в <b>₽</b> (число):"); }
    else if (data === "a_welcome" && isAdmin(uid))   { await promptAdminInput(chatId, uid, mid, "welcome",   "Отправьте новый текст приветствия:"); }
    else if (data === "a_broadcast" && isAdmin(uid)) { await promptAdminInput(chatId, uid, mid, "broadcast", "Отправьте сообщение для рассылки (HTML):"); }
    else if (data === "a_ban" && isAdmin(uid))       { await promptAdminInput(chatId, uid, mid, "ban",       "Отправьте Telegram ID для бан/разбан:"); }
    else if (data === "a_issue_proxy" && isAdmin(uid)){ await promptAdminInput(chatId, uid, mid, "issue_proxy", `<tg-emoji emoji-id="${E.gift}">🎁</tg-emoji> Отправьте <b>Telegram ID</b> пользователя, которому нужно выдать прокси:`);}
    else if (data === "a_reload" && isAdmin(uid))    {
      const ok = await reloadMtg();
      await answerCb(cq.id, ok ? "mtg перезапущен" : "Ошибка перезапуска", true);
    }
    await answerCb(cq.id);
  } catch (e) {
    console.error("[callback]", e);
    await answerCb(cq.id, "Ошибка: " + e.message, true);
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   ДОЛГИЙ ПОЛЛИНГ + HTTP WEBHOOK СЕРВЕР
   ═══════════════════════════════════════════════════════════════════════════ */
let lastUpdateId = 0;
async function poll() {
  try {
    const r = await fetch(`${TG_API}/getUpdates?timeout=30&offset=${lastUpdateId + 1}`);
    const data = await r.json();
    if (data.ok) {
      for (const upd of data.result) {
        lastUpdateId = upd.update_id;
        if (upd.message)        handleMessage(upd.message).catch(e => console.error(e));
        if (upd.callback_query) handleCallback(upd.callback_query).catch(e => console.error(e));
      }
    }
  } catch (e) {
    console.error("[poll]", e.message);
    await new Promise(r => setTimeout(r, 2000));
  }
  setImmediate(poll);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseForm(body) {
  const out = {};
  for (const [k, v] of new URLSearchParams(body)) out[k] = v;
  return out;
}

async function httpHandler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Healthcheck
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, ts: now() }));
  }

  // ----- FreeKassa notification
  if (url.pathname === "/freekassa/webhook" && req.method === "POST") {
    const raw = await readBody(req);
    const ct = (req.headers["content-type"] || "").toLowerCase();
    const p = ct.includes("application/json") ? JSON.parse(raw || "{}") : parseForm(raw);

    if (!fkValidateWebhook(p)) {
      console.warn("[fk] bad sign", p);
      res.writeHead(400); return res.end("bad sign");
    }
    const orderId = String(p.MERCHANT_ORDER_ID);
    const uid = Number(p.us_uid || 0);
    await markPaidAndIssue({ method: "freekassa", extId: orderId, userId: uid });
    res.writeHead(200); return res.end("YES");
  }

  // ----- CryptoBot webhook
  if (url.pathname === "/cryptobot/webhook" && req.method === "POST") {
    const raw = await readBody(req);
    // Проверка подписи (опционально; CryptoBot отправляет crypto-pay-api-signature)
    // Здесь упрощённо: сверяем через check по invoice_id.
    let upd;
    try { upd = JSON.parse(raw); } catch { res.writeHead(400); return res.end("bad json"); }
    if (upd && upd.update_type === "invoice_paid" && upd.payload) {
      const inv = upd.payload;
      if (inv.status === "paid") {
        await markPaidAndIssue({
          method: "cryptobot",
          extId:  String(inv.invoice_id),
          userId: Number(inv.payload || 0),
        });
      }
    }
    res.writeHead(200); return res.end("ok");
  }

  res.writeHead(404); res.end("not found");
}

/* ═══════════════════════════════════════════════════════════════════════════
   СТАРТ
   ═══════════════════════════════════════════════════════════════════════════ */
http.createServer((req, res) => {
  httpHandler(req, res).catch(e => {
    console.error("[http]", e);
    try { res.writeHead(500); res.end("err"); } catch {}
  });
}).listen(PORT, "0.0.0.0", () => {
  console.log(`[http] listening on :${PORT}  (public: ${PUBLIC_URL || "-"})`);
});

// Инициализация secrets.list при старте + первый рестарт mtg, если надо
(async () => {
  try {
    const { count } = await writeSecretsFile();
    console.log(`[init] secrets.list: ${count} активных`);
  } catch (e) { console.warn("[init] writeSecretsFile:", e.message); }
})();

console.log(`[bot] starting polling… admin=${ADMIN_ID}  price=${price()} ₽`);
poll();

// Уведомим админа
if (ADMIN_ID) {
  sendMessage(ADMIN_ID,
    `${em("🤖","bot")} Бот запущен. Порт: <b>${PORT}</b>, цена: <b>${price()} ₽</b>.`);
}

process.on("unhandledRejection", e => console.error("[unhandledRejection]", e));
process.on("uncaughtException",  e => console.error("[uncaughtException]",  e));
