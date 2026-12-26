#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."
rm -rf .wrangler/state/v3/d1 2>/dev/null || true
npx wrangler d1 execute campus-hiring-assessment-db --local --file e2e/seed.sql >/dev/null
# Test-only secrets, so the suite runs the same on any machine (and in CI) without
# .dev.vars; --var wins over .dev.vars, so real local secrets never reach the tests.
# The admin specs sign in with E2E_ADMIN_PASSWORD (default below).
exec npx wrangler dev --local --port 8787 --ip 127.0.0.1 \
  --var SESSION_SECRET:e2e-session-secret-0123456789abcdef \
  --var ADMIN_PASSWORD:"${E2E_ADMIN_PASSWORD:-e2e-admin-pass-12345}" \
  --var PANEL_PASSWORD:e2e-panel-pass-12345 \
  --var OPENAI_API_KEY:e2e-not-a-real-key
