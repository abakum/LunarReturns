#!/usr/bin/env bash
set -euo pipefail

if (( EUID != 0 )); then
    echo 'Запустите установщик через sudo или make wb.' >&2
    exit 1
fi

cd -- "$(dirname -- "$0")"
unit=lunarreturns-wb.service
cfg=/etc/lunarreturns-wb
env_file=$cfg/.env
install -d -o root -g root -m 700 "$cfg"
if [[ ! -e $env_file ]]; then
    (umask 077; printf 'WBCHAT_BOT_TOKEN=\n' > "$env_file")
fi
chown root:root "$env_file"
chmod 600 "$env_file"
if ! grep -Eq "^WBCHAT_BOT_TOKEN=[^[:space:]\"']+$" "$env_file"; then
    if [[ ! -t 0 ]]; then
        echo "Укажите WBCHAT_BOT_TOKEN в $env_file без кавычек: sudoedit $env_file. Затем повторите make wb." >&2
        exit 1
    fi
    if ! IFS= read -rs -p 'Токен WB Chat от @robot: ' token; then
        printf '\nВвод токена отменён.\n' >&2
        exit 1
    fi
    printf '\n' >&2
    if [[ -z $token || $token == *[[:space:]]* || $token == *\"* || $token == *\'* || $token == *\\* ]]; then
        echo 'Вставьте непустой токен без пробелов, кавычек и обратных косых черт.' >&2
        exit 1
    fi
    printf '\nWBCHAT_BOT_TOKEN=%s\n' "$token" >> "$env_file"
    unset token
fi

node_bin=${1:-$(command -v node || true)}
node_bin=$(realpath -e -- "$node_bin" 2>/dev/null) || node_bin=
case $node_bin in
    /usr/bin/*|/usr/local/bin/*|/usr/lib/*|/usr/local/lib/*|/opt/*) ;;
    *) echo 'Нужен системный Node.js вне домашнего каталога.' >&2; exit 1 ;;
esac
if [[ ! $node_bin =~ ^/[a-zA-Z0-9_./+-]+$ || ! -x $node_bin ]] ||
    ! "$node_bin" -e 'require("node:sqlite")'; then
    echo 'Нужен системный Node.js 22.5 или новее с node:sqlite.' >&2
    exit 1
fi

app=/usr/local/lib/lunarreturns-wb
install -d -o root -g root -m 755 "$app" "$app/tgcloud" "$app/dev" "$app/node_modules/sdk"
install -o root -g root -m 644 tgcloud/package.json tgcloud/schema.js "$app/tgcloud/"
cp -R -- tgcloud/handlers tgcloud/lib tgcloud/tasks "$app/tgcloud/"
install -o root -g root -m 644 dev/polling-handlers.mjs "$app/dev/"
install -d -o root -g root -m 755 "$app/runtime"
install -o root -g root -m 644 runtime/*.cjs runtime/wb-ctoday.mjs runtime/wb-chtml.mjs "$app/runtime/"
install -o root -g root -m 644 dev/sdk-mock/index.js dev/sdk-mock/package.json "$app/node_modules/sdk/"
install -o root -g root -m 644 dev/tg-sqlite.mjs "$app/node_modules/sdk/db.js"
install -o root -g root -m 644 lunarreturns-wb.js "$app/lunarreturns-wb.js"
"$node_bin" --input-type=module -e 'await import(process.argv[1])' "$app/dev/polling-handlers.mjs"
"$node_bin" --input-type=module -e 'await import(process.argv[1])' "$app/runtime/wb-ctoday.mjs"
sed "s|@NODE@|$node_bin|g" lunarreturns-wb.service.in > "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl enable "$unit"
systemctl restart "$unit"
systemctl --quiet is-active "$unit"
