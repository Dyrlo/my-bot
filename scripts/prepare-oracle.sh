#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -un)" != "opc" ]]; then
    echo "Run this script as the opc user." >&2
    exit 1
fi

app_dir="/home/opc/my-bot"
env_file="$app_dir/.env"

mkdir -p "$app_dir/data"
if [[ ! -e "$env_file" ]]; then
    install -m 600 /dev/null "$env_file"
fi

for name in \
    DISCORD_TOKEN CLIENT_ID GUILD_ID \
    DELTA_DISCORD_TOKEN DELTA_GUILD_ID DELTA_CLIENT_ID \
    DELTA_SUBMISSION_CHANNEL_ID DELTA_REVIEW_CHANNEL_ID \
    DELTA_MEMBER_REPORT_CHANNEL_ID DELTA_REVIEWER_REPORT_CHANNEL_ID \
    DELTA_APPLICATION_CHANNEL_ID DELTA_APPLICATION_REVIEW_CHANNEL_ID \
    DELTA_MEMBER_ROLE_ID DELTA_PRELIMINARY_ROLE_ID \
    DELTA_COMMANDER_ROLE_IDS DELTA_DATA_PATH; do
    if ! grep -q "^${name}=" "$env_file"; then
        value=
        case "$name" in
            DELTA_GUILD_ID) value=1013460105750118440 ;;
            DELTA_CLIENT_ID) value=1587141502864199874 ;;
            DELTA_SUBMISSION_CHANNEL_ID) value=1163432307194077194 ;;
            DELTA_REVIEW_CHANNEL_ID) value=1587354696400633886 ;;
            DELTA_MEMBER_REPORT_CHANNEL_ID) value=1531312858858524844 ;;
            DELTA_REVIEWER_REPORT_CHANNEL_ID) value=1587356830516912249 ;;
            DELTA_APPLICATION_CHANNEL_ID) value=1203428349968384050 ;;
            DELTA_APPLICATION_REVIEW_CHANNEL_ID) value=1587365488730570923 ;;
            DELTA_MEMBER_ROLE_ID) value=1153744752659935312 ;;
            DELTA_PRELIMINARY_ROLE_ID) value=1555026999112761446 ;;
            DELTA_COMMANDER_ROLE_IDS) value=1241416855768268880,1292302214940852255 ;;
            DELTA_DATA_PATH) value=data/delta.json ;;
        esac
        printf '%s=%s\n' "$name" "$value" >> "$env_file"
    fi
done

chmod 600 "$env_file"
echo "Prepared $app_dir/.env (mode 600). Set the main bot token and the DELTA bot token before starting each bot."
