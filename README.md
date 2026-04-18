# 🤖 MTProto Proxy Seller Bot

Telegram-бот для продажи персональных MTProto-прокси (тариф — **навсегда**).
Платежи: **FreeKassa** (карты РФ) + **CryptoBot** (USDT).
Поддержка **Premium Custom Emoji** через `<tg-emoji>`.

---

## 🧩 Архитектура

```
┌──────────────┐    polling     ┌──────────────┐
│ Telegram API │ ◄────────────► │    bot.js    │
└──────────────┘                │  (Node 18+)  │
                                │              │
            FreeKassa / Crypto  │  better-sqlite3│
            webhook  ────────►  │  HTTP :3000  │
                                └──────┬───────┘
                                       │ docker restart
                                       ▼
                        ┌──────────────────────────┐
                        │ nineseconds/mtg:2        │
                        │ 0.0.0.0:443 multi-secret │
                        │ /opt/mtg/secrets.list    │
                        └──────────────────────────┘
```

- Один контейнер **mtg** на порту `443`.
- Секреты хранятся в `/opt/mtg/secrets.list` (одна строка — один секрет).
- Бот при выдаче/отзыве секрета переписывает список и делает `docker restart mtproto-proxy`.
- Формат секретов: **FakeTLS** `ee<32-hex><host-hex>` (по умолчанию маскировка под `www.google.com`).

---

## 📦 Установка на VPS (Ubuntu 22.04 / Debian 12)

### 1. Базовая подготовка
```bash
apt update && apt upgrade -y
apt install -y curl git build-essential sqlite3 ca-certificates
```

### 2. Docker
```bash
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker
```

### 3. Node.js 20
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt install -y nodejs
node -v   # должно быть v20.x
```

### 4. Выкладываем бот
```bash
mkdir -p /opt/mtproto-bot
cd /opt/mtproto-bot

# закинь сюда файлы: bot.js, emojis.js, package.json, .env.example, start-mtg.sh, mtproto-bot.service
# например через scp:
#   scp -r ./mtproto-bot/* root@VPS_IP:/opt/mtproto-bot/

cp .env.example .env
nano .env           # заполни все значения (см. раздел ниже)

npm install --omit=dev
```

### 5. Первичный запуск MTG-контейнера
```bash
mkdir -p /opt/mtg
touch /opt/mtg/secrets.list
chmod +x /opt/mtproto-bot/start-mtg.sh

# Подтягиваем переменные из .env (PROXY_PORT, MTG_CONTAINER)
set -a; source /opt/mtproto-bot/.env; set +a
/opt/mtproto-bot/start-mtg.sh

docker ps          # должен светиться mtproto-proxy
docker logs mtproto-proxy --tail 30
```

### 6. Systemd-сервис бота
```bash
cp /opt/mtproto-bot/mtproto-bot.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mtproto-bot
systemctl status mtproto-bot
tail -f /var/log/mtproto-bot.log
```

### 7. Открываем порты
```bash
ufw allow 443/tcp      # MTProto
ufw allow 3000/tcp     # webhook (или закрой и проксируй через nginx, см. ниже)
ufw enable
```

### 8. (Рекомендуется) HTTPS для webhook через Nginx + Let's Encrypt
FreeKassa и CryptoBot шлют уведомления на публичный URL. Лучше поднять HTTPS:

```bash
apt install -y nginx certbot python3-certbot-nginx
```

`/etc/nginx/sites-available/mtproto-bot`:
```nginx
server {
    listen 80;
    server_name bot.example.com;

    location /freekassa/webhook { proxy_pass http://127.0.0.1:3000; }
    location /cryptobot/webhook { proxy_pass http://127.0.0.1:3000; }
    location /healthz           { proxy_pass http://127.0.0.1:3000; }
}
```

```bash
ln -s /etc/nginx/sites-available/mtproto-bot /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d bot.example.com
```

В **.env** укажи:
```
PUBLIC_URL=https://bot.example.com
```

---

## 🔑 Настройка `.env`

| Переменная | Назначение |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Токен бота из [@BotFather](https://t.me/BotFather) |
| `ADMIN_TELEGRAM_ID` | Твой Telegram ID (узнать в [@userinfobot](https://t.me/userinfobot)) |
| `PROXY_HOST` | IP или домен VPS, который увидят клиенты |
| `PROXY_PORT` | Порт mtg (обычно `443`) |
| `MTG_CONTAINER` | Имя docker-контейнера (по умолчанию `mtproto-proxy`) |
| `MTG_FAKE_TLS_HOST` | Сайт для FakeTLS-маскировки (`www.google.com`, `www.cloudflare.com`…) |
| `DEFAULT_PRICE_RUB` | Стартовая цена (меняется из админки) |
| `FK_SHOP_ID` / `FK_SECRET1` / `FK_SECRET2` | FreeKassa: магазин и секреты (в ЛК FreeKassa) |
| `CRYPTOBOT_TOKEN` | Токен из [@CryptoBot](https://t.me/CryptoBot) → Crypto Pay → Create App |
| `CRYPTO_USDT_RATE` | Курс ₽ за 1 USDT (обнови вручную при необходимости) |
| `PUBLIC_URL` | Публичный URL (для webhook-ов платёжек) |
| `PORT` | Локальный порт HTTP-сервера бота |

### В ЛК FreeKassa укажи:
- **URL уведомления (Notification URL):** `https://bot.example.com/freekassa/webhook`
- **URL успеха:** `https://t.me/<имя_бота>`
- **URL ошибки:** `https://t.me/<имя_бота>`
- **Разрешить IP webhook:** оставь по умолчанию или ограничь их IP.

### В @CryptoBot → Crypto Pay → My Apps:
- **Webhook URL:** `https://bot.example.com/cryptobot/webhook`
- Включи **Invoice paid** событие.

---

## 🛠 Админ-панель

Команда **/admin** (только для `ADMIN_TELEGRAM_ID`). Возможности:

| Кнопка | Что делает |
|---|---|
| 🏷 Изменить цену | Редактирование стоимости в ₽ (live, без перезапуска) |
| 📣 Рассылка | Отправка HTML-сообщения всем незабаненным пользователям |
| 🚫 Бан / разбан | По Telegram ID: блокирует пользователя и **отзывает его прокси** |
| 🔄 Перезапустить mtg | Ручной `docker restart mtproto-proxy` |
| 📝 Изменить приветствие | Текст в главном меню |

Статистика сверху: общее число пользователей, банов, активных прокси, сумма оплат за всё время и за сегодня.

---

## 🔍 Проверка работы

```bash
# здоровье бота
curl http://127.0.0.1:3000/healthz

# список активных секретов
cat /opt/mtg/secrets.list

# логи бота
tail -f /var/log/mtproto-bot.log

# логи mtg
docker logs -f mtproto-proxy
```

Ручная проверка прокси (как в твоём примере):
```bash
docker run --rm -p 4443:4443 nineseconds/mtg:2 \
  simple-run -n 1.1.1.1 -i prefer-ipv4 0.0.0.0:4443 ee4328a7...
```

---

## 🗂 Структура проекта

```
/opt/mtproto-bot/
├── bot.js                 # основной код бота
├── emojis.js              # маппинг Premium Custom Emoji
├── package.json
├── .env                   # из .env.example
├── start-mtg.sh           # первичный запуск mtg-контейнера
├── mtproto-bot.service    # systemd unit
└── bot.db                 # SQLite (создаётся автоматически)

/opt/mtg/
├── entry.sh               # входная точка контейнера (генерит start-mtg.sh)
├── secrets.list           # список активных секретов (редактирует бот)
└── config.toml            # опциональный конфиг mtg (не обязателен)
```

---

## ⚠️ Важные моменты

1. **Порт 443**. Если на VPS уже крутится что-то на 443 (nginx, panel), либо меняй `PROXY_PORT` на другой (например 8443), либо забирай 443 целиком под mtg. FakeTLS лучше работает именно на 443.
2. **IPv6**. При необходимости IPv6 — запусти контейнер с `-i prefer-ipv6`.
3. **Курс USDT**. В .env. можно позже подвязать автообновление через CoinGecko — в базовой версии поправляется вручную.
4. **База данных**. `bot.db` бэкапь регулярно (`cp bot.db bot.db.bak`).
5. **Безопасность**. Не клади в репозиторий `.env` — только `.env.example`.

---

## 🚀 Быстрые команды

```bash
# перезапуск бота
systemctl restart mtproto-bot

# остановить бота, не трогая mtg
systemctl stop mtproto-bot

# обновить код и рестартнуть
cd /opt/mtproto-bot && git pull && npm i --omit=dev && systemctl restart mtproto-bot

# посмотреть клиентов и секреты
sqlite3 /opt/mtproto-bot/bot.db "SELECT u.id, u.username, p.secret, p.active, datetime(p.created_at,'unixepoch') FROM proxies p JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 20;"
```

Готово. Запускаем, проверяем `/start`, оплачиваем тестовый платёж — и бот сам выдаёт персональный прокси с QR-кодом и ссылкой `tg://proxy?...`.
