#!/usr/bin/env bash
# start-mtg.sh — запуск/пересоздание контейнера nineseconds/mtg:2
# с набором секретов из /opt/mtg/secrets.list (по одному на строку).
#
# Скрипт вызывается вручную ОДИН раз при установке. Далее бот сам делает
# `docker restart mtproto-proxy` — при рестарте контейнер перечитает список.
#
# Логика: генерим entry-скрипт, который читает secrets.list и вызывает
# `mtg simple-run` повторяя флаг -s (mtg v2 поддерживает несколько -s).

set -euo pipefail

CONTAINER="${MTG_CONTAINER:-mtproto-proxy}"
PORT="${PROXY_PORT:-443}"
DIR="${MTG_DIR:-/opt/mtg}"
LIST="$DIR/secrets.list"

mkdir -p "$DIR"
[ -f "$LIST" ] || : > "$LIST"

cat > "$DIR/entry.sh" <<'EOS'
#!/bin/sh
set -e
ARGS=""
while IFS= read -r s; do
  [ -z "$s" ] && continue
  ARGS="$ARGS -s $s"
done < /config/secrets.list
# Если список пуст — создаём технический dummy-секрет, чтобы контейнер стартанул
if [ -z "$ARGS" ]; then
  DUMMY="ee$(head -c16 /dev/urandom | hexdump -e '1/1 "%02x"')$(printf 'www.google.com' | hexdump -e '1/1 "%02x"')"
  ARGS="-s $DUMMY"
fi
echo "[entry] starting mtg with secrets:"
for a in $ARGS; do [ "$a" != "-s" ] && echo "  - $a"; done
exec mtg simple-run -n 1.1.1.1 -i prefer-ipv4 0.0.0.0:PORT_PLACEHOLDER $ARGS
EOS
sed -i "s/PORT_PLACEHOLDER/${PORT}/" "$DIR/entry.sh"
chmod +x "$DIR/entry.sh"

# удаляем старый контейнер, если есть
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

docker run -d \
  --name "$CONTAINER" \
  --restart unless-stopped \
  -p "${PORT}:${PORT}" \
  -v "$DIR:/config" \
  --entrypoint /config/entry.sh \
  nineseconds/mtg:2

echo "[ok] контейнер $CONTAINER запущен на порту $PORT"
echo "[ok] секреты читаются из $LIST"
