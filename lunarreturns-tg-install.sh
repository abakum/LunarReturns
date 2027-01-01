#!/usr/bin/env bash
set -euo pipefail

if (( EUID != 0 )); then
    echo 'Запустите установщик через sudo или make tg.' >&2
    exit 1
fi

cd -- "$(dirname -- "$0")"
unit=lunarreturns-tg.service
cfg=/etc/lunarreturns-tg
env_file=$cfg/.env
install -d -o root -g root -m 700 "$cfg"
if [[ ! -e $env_file ]]; then
    (umask 077; printf 'TG_TOKEN=\n' > "$env_file")
fi
chown root:root "$env_file"
chmod 600 "$env_file"
configured=
while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ ^[[:space:]]*TG_TOKEN=(.*)$ ]]; then
        configured=${BASH_REMATCH[1]}
    fi
done < "$env_file"
if [[ $configured != *[^[:space:]\"\']* ]]; then
    if [[ ! -t 0 ]]; then
        echo "Укажите TG_TOKEN в $env_file: sudoedit $env_file. Затем повторите make tg." >&2
        exit 1
    fi
    if ! IFS= read -rs -p 'Токен отдельного Telegram-бота от @BotFather: ' token; then
        printf '\nВвод токена отменён.\n' >&2
        exit 1
    fi
    printf '\n' >&2
    if [[ ! $token =~ ^[0-9]+:[a-zA-Z0-9_-]+$ ]]; then
        echo 'Токен Telegram должен иметь формат ID:секрет.' >&2
        exit 1
    fi
    printf '\nTG_TOKEN=%s\n' "$token" >> "$env_file"
    unset token
fi
unset configured line BASH_REMATCH

node_bin=${1:-$(command -v node || true)}
node_bin=$(realpath -e -- "$node_bin" 2>/dev/null) || node_bin=
case $node_bin in
    /usr/bin/*|/usr/local/bin/*|/usr/lib/*|/usr/local/lib/*|/opt/*) ;;
    *) echo 'Нужен системный Node.js вне домашнего каталога.' >&2; exit 1 ;;
esac
if [[ ! $node_bin =~ ^/[a-zA-Z0-9_./+-]+$ || ! -x $node_bin ]] || ! "$node_bin" -e 'require("node:sqlite")'; then
    echo 'Нужен системный Node.js 22.5 или новее с node:sqlite.' >&2
    exit 1
fi

app=/usr/local/lib/lunarreturns-tg
install -d -o root -g root -m 755 "$app" "$app/dev" "$app/tgcloud" "$app/node_modules" "$app/node_modules/sdk"
install -o root -g root -m 644 dev/poll.mjs dev/polling-handlers.mjs "$app/dev/"
install -d -o root -g root -m 755 "$app/runtime"
install -o root -g root -m 644 runtime/*.cjs "$app/runtime/"
install -o root -g root -m 644 runtime/wb-chtml.mjs "$app/runtime/"
install -o root -g root -m 644 tgcloud/package.json tgcloud/schema.js "$app/tgcloud/"
cp -R -- tgcloud/handlers tgcloud/lib tgcloud/tasks "$app/tgcloud/"
install -o root -g root -m 644 dev/sdk-mock/index.js dev/sdk-mock/package.json "$app/node_modules/sdk/"
install -o root -g root -m 644 dev/tg-sqlite.mjs "$app/node_modules/sdk/db.js"
"$node_bin" --input-type=module -e 'await import(process.argv[1])' "$app/dev/polling-handlers.mjs"
sed "s|@NODE@|$node_bin|g" lunarreturns-tg.service.in > "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl enable "$unit"
systemctl restart "$unit"
systemctl --quiet is-active "$unit"
