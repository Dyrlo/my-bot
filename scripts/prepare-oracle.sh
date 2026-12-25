#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -un)" != "ubuntu" ]]; then
    echo "Run this script as the ubuntu user." >&2
    exit 1
fi

app_dir="/home/ubuntu/my-bot"
env_file="$app_dir/.env"

mkdir -p "$app_dir/data"
if [[ ! -e "$env_file" ]]; then
    install -m 600 /dev/null "$env_file"
fi

for name in DISCORD_TOKEN CLIENT_ID GUILD_ID; do
    if ! grep -q "^${name}=" "$env_file"; then
        printf '%s=\n' "$name" >> "$env_file"
    fi
done

chmod 600 "$env_file"
echo "Prepared $app_dir/.env (mode 600). Set DISCORD_TOKEN, CLIENT_ID, and GUILD_ID before deploying."
