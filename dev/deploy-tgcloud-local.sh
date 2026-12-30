#!/usr/bin/env bash
set +x
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

config=/etc/lunarreturns-tgc
env_file=$config/.env
unset TGCLOUD_TOKEN TGCLOUD_APP_ID

(( EUID != 0 )) || fail 'Run make tgc as your regular user, not as root.'
[[ -x /usr/bin/node ]] || fail 'Install Node.js 24 at /usr/bin/node for the deployment service.'
sudo -v
sudo install -d -o root -g root -m 700 "$config"

sudo bash -c '
    set +x
    set -euo pipefail
    fail() { printf "%s\n" "$*" >&2; exit 1; }
    env_file=$1
    if [[ -e $env_file || -L $env_file ]]; then
        [[ -f $env_file && ! -L $env_file && $(stat -c "%u:%g:%a" -- "$env_file") == 0:0:600 ]] ||
            fail "Expected a regular root:root file with mode 600: $env_file"
        exit 0
    fi
    [[ -t 0 && -t 2 ]] || fail "Run make tgc once in a terminal to configure $env_file."
    IFS= read -rs -p "Telegram Serverless CLI Access Token: " token || fail "Could not read CLI token."
    printf "\n" >&2
    [[ $token =~ ^app[0-9]+:[A-Za-z0-9_-]+$ ]] || fail "Expected a CLI Access Token in the form app<number>:<secret>."
    app=${token%%:*}
    umask 077
    temp=$(mktemp -- "$env_file.XXXXXX")
    trap '\''rm -f -- "$temp"'\'' EXIT
    printf "TGCLOUD_APP_ID=%s\nTGCLOUD_TOKEN=%s\n" "$app" "$token" > "$temp"
    chown root:root "$temp"
    ln -T -- "$temp" "$env_file"
' bash "$env_file"

npm run build:tgcloud
npm run test:tgcloud

# Only the built project and the CLI cross into the service, not local CLI state.
unit=lunarreturns-tgc
sudo -v
tar -cf - dev/deploy-tgcloud.mjs node_modules .tgcloud/build/tgcloud .tgcloud/build/tgcloud.jsonc .tgcloud/build/package.json |
    sudo -n systemd-run --quiet --wait --pipe --collect --unit="$unit" \
        --property=DynamicUser=yes --property="EnvironmentFile=$env_file" \
        --property="RuntimeDirectory=$unit" --property=RuntimeDirectoryMode=0700 \
        --property="WorkingDirectory=/run/$unit" --property=UMask=0077 \
        /bin/bash -c '/usr/bin/tar -xf - && exec /usr/bin/node dev/deploy-tgcloud.mjs'
