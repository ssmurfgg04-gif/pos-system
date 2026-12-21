#!/usr/bin/env bash
# Builds a scratch LedgerPOS cloud on plain Postgres and runs the cloud tests.
# Usage: PGHOST=... PGPORT=... PGUSER=postgres db/test/run.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB="${TEST_DB:-ledgerpos_cloud_test}"
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB"
for f in db/test/00-supabase-stand-ins.sql db/bootstrap/00-tables.sql db/bootstrap/10-functions.sql \
         db/deploy-v1180-backend-fixes.sql db/deploy-v1180-backend-fixes.sql; do
  psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f" >/dev/null 2>&1 || { psql -v ON_ERROR_STOP=1 -d "$DB" -f "$f"; exit 1; }
done
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f db/test/10-cloud-tests.sql 2>&1 | sed -n 's/^.*NOTICE:  //p; /ALL CLOUD TESTS PASSED/p; /FAIL/p; /ERROR/p'
