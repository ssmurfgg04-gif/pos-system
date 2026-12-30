#!/usr/bin/env bash
# Builds a scratch LedgerPOS cloud on plain Postgres and runs the cloud tests:
#   v1.17 cloud -> v1.18 fixes (applied twice) -> tests
#   -> rollback -> must match the v1.17 cloud exactly -> v1.18 again -> tests
# Usage: PGHOST=... PGPORT=... PGUSER=postgres db/test/run.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB="${TEST_DB:-ledgerpos_cloud_test}"
BASE="${DB}_v117"
AGAIN="${DB}_again"

apply() { # db file
  psql -q -v ON_ERROR_STOP=1 -d "$1" -f "$2" >/dev/null 2>&1 || { psql -v ON_ERROR_STOP=1 -d "$1" -f "$2"; exit 1; }
}
tests() {
  out=$(psql -q -v ON_ERROR_STOP=1 -d "${DB}" -f db/test/10-cloud-tests.sql 2>&1) || { echo "$out"; exit 1; }
  echo "$out" | sed -n 's/^.*NOTICE:  //p; /FAIL/p; /ERROR/p'
  echo "$out" | grep -q "ALL CLOUD TESTS PASSED" || { echo "cloud tests did not all pass"; exit 1; }
}
fingerprint() { # every public function's full text, sorted
  psql -Atq -d "$1" -c "select p.oid::regprocedure::text || ':' || md5(pg_get_functiondef(p.oid))
                         from pg_proc p where p.pronamespace = 'public'::regnamespace order by 1"
}

for d in "$DB" "$BASE" "$AGAIN"; do
  psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $d" -c "create database $d"
  for f in db/test/00-supabase-stand-ins.sql db/bootstrap/00-tables.sql db/bootstrap/10-functions.sql; do
    apply "$d" "$f"
  done
done

echo "== v1.18 fixes, applied twice"
apply "$DB" db/deploy-v1180-backend-fixes.sql
apply "$DB" db/deploy-v1180-backend-fixes.sql
tests

echo "== rollback to v1.17"
apply "$DB" db/deploy-v1180-rollback.sql
if ! diff <(fingerprint "$BASE") <(fingerprint "$DB"); then
  echo "FAIL: rollback did not give back the v1.17 functions exactly"; exit 1
fi
echo "PASS: rollback gives back all v1.17 functions exactly"
keys=$(psql -Atq -d "$DB" -c "select (select tuma_api_key from store_payment_profiles where tuma_api_key <> '' limit 1)
  || '|' || (select consumer_secret from store_daraja_keys where consumer_secret <> '' limit 1)")
[ "$keys" = "tuma-secret-key|cs" ] || { echo "FAIL: rollback did not put the saved keys back where v1.17 reads them ($keys)"; exit 1; }
echo "PASS: rollback puts the saved payment and Safaricom keys back where v1.17 reads them"

echo "== fresh cloud: v1.18 fixes, rollback, v1.18 fixes again"
apply "$AGAIN" db/deploy-v1180-backend-fixes.sql
apply "$AGAIN" db/deploy-v1180-rollback.sql
apply "$AGAIN" db/deploy-v1180-backend-fixes.sql
DB="$AGAIN" tests

echo "== v1.19 invoice photo counting, applied twice"
apply "$AGAIN" db/deploy-v1190-invoice-scans.sql
apply "$AGAIN" db/deploy-v1190-invoice-scans.sql
out=$(psql -q -v ON_ERROR_STOP=1 -d "$AGAIN" -f db/test/20-invoice-scans.sql 2>&1) || { echo "$out"; exit 1; }
echo "$out" | sed -n 's/^.*NOTICE:  //p'
echo "$out" | grep -q "ALL INVOICE SCAN TESTS PASSED" || { echo "invoice scan tests did not all pass"; exit 1; }
echo "== v1.19 nightly cloud copy, applied twice"
apply "$AGAIN" db/deploy-v1190-cloud-backup.sql
apply "$AGAIN" db/deploy-v1190-cloud-backup.sql
out=$(psql -q -v ON_ERROR_STOP=1 -d "$AGAIN" -f db/test/30-cloud-backup.sql 2>&1) || { echo "$out"; exit 1; }
echo "$out" | sed -n 's/^.*NOTICE:  //p'
echo "$out" | grep -q "ALL CLOUD BACKUP TESTS PASSED" || { echo "cloud backup tests did not all pass"; exit 1; }
echo "ALL CLOUD CHECKS PASSED (fixes, rollback, re-apply)"
