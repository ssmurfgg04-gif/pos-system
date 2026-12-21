#!/usr/bin/env bash
# Puts the release cloud settings into the job's environment: repository
# variables first, otherwise .github/release-cloud.env (v1.18).
set -euo pipefail
url="${VAR_CLOUD_URL:-}"
key="${VAR_CLOUD_ANON_KEY:-}"
if [ -z "$url" ] || [ -z "$key" ]; then
  url=$(sed -n 's/^LEDGERPOS_RELEASE_CLOUD_URL=//p' .github/release-cloud.env)
  key=$(sed -n 's/^LEDGERPOS_RELEASE_CLOUD_ANON_KEY=//p' .github/release-cloud.env)
fi
case "$url" in https://*.supabase.co) ;; *) echo "release cloud address looks wrong"; exit 1;; esac
case "$key" in eyJ*) ;; *) echo "release cloud key looks wrong"; exit 1;; esac
{
  echo "LEDGERPOS_RELEASE_CLOUD_URL=$url"
  echo "LEDGERPOS_RELEASE_CLOUD_ANON_KEY=$key"
} >> "$GITHUB_ENV"
echo "release cloud settings loaded"
