#!/usr/bin/env bash
# Deploy the feature preview with its runtime-only admin secrets.
# Secret values are read from Cloudflare Workers Builds environment variables
# and piped to Wrangler. They are never printed or committed to Git.

set -euo pipefail

: "${ADMIN_PASSWORD:?Le secret de compilation ADMIN_PASSWORD doit être défini dans Cloudflare.}"
: "${SESSION_SECRET:?Le secret de compilation SESSION_SECRET doit être défini dans Cloudflare.}"

PREVIEW_NAME="${CF_PREVIEW_NAME:-feature/reservation-system}"

printf '%s' "$ADMIN_PASSWORD" | npx wrangler preview secret put ADMIN_PASSWORD --name "$PREVIEW_NAME"
printf '%s' "$SESSION_SECRET" | npx wrangler preview secret put SESSION_SECRET --name "$PREVIEW_NAME"

exec npx wrangler preview
