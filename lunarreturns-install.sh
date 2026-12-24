#!/usr/bin/env bash
# Установка/обновление системного сервиса lunarreturns (VK-бот юбилеев).
# Идемпотентен: повторный запуск обновляет юнит и перезапускает сервис.
# Работает с любым клоном репо: путь к репо и node подставляются из окружения.
#
# Сервис изолирован от пользователя-установщика: DynamicUser без логина,
# база в /var/lib/lunarreturns, токен в /etc/lunarreturns/.env.
#
#   sudo ./lunarreturns-install.sh [путь-к-node]
#
# Без аргумента node ищется как у текущего пользователя (nvm), иначе /usr/bin/node.
set -euo pipefail

cd "$(dirname "$0")"
DIR=$(pwd)
TEMPLATE=lunarreturns.service.in
UNIT=lunarreturns.service
TARGET=/etc/systemd/system/$UNIT
CFG=/etc/lunarreturns
ENV_FILE="$CFG/.env"
RUN_USER=${SUDO_USER:-$USER}
HOME_DIR=$(getent passwd "$RUN_USER" | cut -d: -f6)

# 1. токен
if [ "$(id -u)" -ne 0 ]; then
    echo "нужен root: запустите sudo $0 $*" >&2
    exit 1
fi
install -d -o root -g root -m 700 "$CFG"
if [[ ! -e $ENV_FILE ]]; then
    (umask 077; printf 'VK_TOKEN=\n' > "$ENV_FILE")
fi
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"
configured=
while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ ^[[:space:]]*VK_TOKEN=(.*)$ ]]; then
        configured=${BASH_REMATCH[1]}
    fi
done < "$ENV_FILE"
if [[ $configured != *[^[:space:]\"\']* ]]; then
    if [[ ! -t 0 ]]; then
        echo "Укажите VK_TOKEN в $ENV_FILE: sudoedit $ENV_FILE. Затем повторите установку." >&2
        exit 1
    fi
    if ! IFS= read -rs -p 'Токен сообщества ВК: ' token; then
        printf '\nВвод токена отменён.\n' >&2
        exit 1
    fi
    printf '\n' >&2
    if [[ -z $token || $token == *[[:space:]]* || $token == *\"* || $token == *\'* || $token == *\\* ]]; then
        echo 'Вставьте непустой токен без пробелов, кавычек и обратных косых черт.' >&2
        exit 1
    fi
    printf '\nVK_TOKEN=%s\n' "$token" >> "$ENV_FILE"
    unset token
fi
unset configured line BASH_REMATCH

# 2. путь к node
NODE_BIN=${1:-}
if [ -z "$NODE_BIN" ]; then
    NODE_BIN=$(command -v node || true)
    if [ -z "$NODE_BIN" ] && [ -d "$HOME_DIR/.nvm/versions/node" ]; then
        NODE_BIN="$HOME_DIR/.nvm/versions/node/$(ls "$HOME_DIR/.nvm/versions/node" | sort -V | tail -1)/bin/node"
    fi
fi
[ -x "$NODE_BIN" ] || { echo "node не найден, укажите: $0 /путь/к/node"; exit 1; }
echo "node: $NODE_BIN"

# 3. остановить сервис перед перезаписью скрипта (если запущен)
if systemctl is-active --quiet $UNIT 2>/dev/null; then
    systemctl stop $UNIT
    echo "сервис остановлен для обновления"
fi
pkill -u "$RUN_USER" -f "node .*$DIR/lunarreturns.js" 2>/dev/null && echo "ручной экземпляр остановлен" || true

# 4. скрипт, общий канон логики (tgcloud/lib/*.cjs) и база —
#    в /var/lib/lunarreturns
#    (домашние каталоги пользователей не читаются системным сервисом),
#    старая база из репо переносится
install -d -m 700 /var/lib/lunarreturns
install -m 644 "$DIR/lunarreturns.js" /var/lib/lunarreturns/lunarreturns.js
install -d -m 755 /var/lib/lunarreturns/vk/handlers /var/lib/lunarreturns/vk/lib
install -m 644 "$DIR"/vk/*.js /var/lib/lunarreturns/vk/
install -m 644 "$DIR"/vk/handlers/*.js /var/lib/lunarreturns/vk/handlers/
install -m 644 "$DIR"/vk/lib/*.js /var/lib/lunarreturns/vk/lib/
install -d -m 755 /var/lib/lunarreturns/runtime
install -m 644 "$DIR"/runtime/*.cjs /var/lib/lunarreturns/runtime/
# общий канон логики (план .kilo/plans/20261107-shared-modules-plan.md,
# волна A2 — 20261108): lunarreturns.js требует tgcloud/lib/<мод>.cjs
# (kinship, astro, religion, text, parse, chart, font-cyr, tree, flat);
# layout повторяет репо — тот же путь
# require, что и в клоне; шрифт диаграммы — font-cyr.cjs рядом с chart.cjs
install -d -m 755 /var/lib/lunarreturns/tgcloud/lib
install -m 644 "$DIR"/tgcloud/lib/*.cjs /var/lib/lunarreturns/tgcloud/lib/
if [ -f "$DIR/db.json" ] && [ ! -f /var/lib/lunarreturns/db.json ] && [ ! -f /var/lib/lunarreturns/db.json.migrated ]; then
    install -m 600 "$DIR/db.json" /var/lib/lunarreturns/db.json
    echo "база перенесена: $DIR/db.json -> /var/lib/lunarreturns/db.json"
fi
if [ -f /var/lib/lunarreturns/db.json.migrated ]; then
    echo "база сконвертирована (db.json.migrated — резерв прежнего db.json)"
elif [ -f /var/lib/lunarreturns/db.json ]; then
    echo "db.json ждёт конвертации при первом старте сервиса"
fi

# 5. юнит из шаблона (пути, node)
sed -e "s|@CFG@|$CFG|g" \
    -e "s|@NODE@|$NODE_BIN|g" \
    "$TEMPLATE" > "$TARGET"

# 6. установка и запуск
systemctl daemon-reload
systemctl enable --now $UNIT 2>/dev/null || systemctl restart $UNIT

sleep 2
systemctl --no-pager --lines 5 status $UNIT || true
echo
echo "Логи:      journalctl -u $UNIT -f"
echo "База:      /var/lib/lunarreturns/lunarreturns.db (конвертация: $ENV_FILE.migrated)"
echo "Токен:     $ENV_FILE"
echo "Остановка: sudo systemctl disable --now $UNIT"
