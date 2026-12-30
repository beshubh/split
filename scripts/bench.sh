#!/usr/bin/env bash
# Sends N /sync requests to production while `wrangler tail` records CPU time.
#   scripts/bench.sh <base-url> <session-token> [N]
set -euo pipefail
URL=$1; TOKEN=$2; N=${3:-50}
OUT=$(mktemp)
WRANGLER_HIDE_BANNER=true npx wrangler tail split --format json > "$OUT" 2>/dev/null &
TAIL=$!
sleep 8
for i in $(seq "$N"); do
  curl -s -o /dev/null -X POST "$URL/api/sync" -H "Origin: $URL" -H 'content-type: application/json' \
    -H "Cookie: split_sid=$TOKEN" -d '{"groups":{}}'
done
sleep 10
kill "$TAIL" 2>/dev/null || true
node scripts/cpu-stats.mjs "$OUT"
