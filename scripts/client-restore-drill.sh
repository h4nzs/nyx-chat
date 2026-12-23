#!/usr/bin/env bash
# CLIENT RESTORE DRILL: restore a `.nyxbak` archive over a REAL Postgres dump.
#
# Why it exists: `backupRestore.test.ts` uses fake stores and a fake crypto backend,
# so it proves the mapping logic, not that an archive from a real client restores on
# top of real dumped data. This drill closes that gap: the dump is taken the way the
# daily backup takes it (`pg_dump -Fc`), restored into a throwaway cluster, and the
# client rows are then built from that restore and run through the production path
# (argon2id KDF, XChaCha20-Poly1305, the production SQLite stores on a `node:sqlite`
# driver; no Dexie table is faked).
#
# It never touches the live database: its own `initdb` cluster in /tmp, its own port,
# removed at the end by a trap, also on failure.
#
#   bash scripts/client-restore-drill.sh
#   NYX_CLIENT_DRILL_DIR=/tmp/x NYX_CLIENT_DRILL_PORT=15433 bash scripts/...
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${NYX_CLIENT_DRILL_DIR:-/tmp/nyx-client-restore-drill}"
# Not `PORT`: `server/.env` defines `PORT=4000` (the live API) and this script reads
# that file. The shared name once made the postgres drill bind port 4000 and fail with
# "could not create listen socket", which the drill found by itself.
DRILL_PORT="${NYX_CLIENT_DRILL_PORT:-15433}"
# `tsx` is not a web package dependency: in CI (workspace `pnpm install`) the binary
# only exists in `server/node_modules/.bin`, so the drill failed at step 1. Look in
# several places and fall back to PATH.
TSX="${NYX_TSX:-}"
if [ -z "$TSX" ]; then
  for candidate in \
    "$ROOT/web/node_modules/.bin/tsx" \
    "$ROOT/server/node_modules/.bin/tsx" \
    "$ROOT/node_modules/.bin/tsx"; do
    if [ -x "$candidate" ]; then TSX="$candidate"; break; fi
  done
fi
if [ -z "$TSX" ]; then TSX="$(command -v tsx 2>/dev/null || true)"; fi
# Can be overridden to prove the harness is not blind: run a deliberately damaged copy
# of the script (for example shift one ciphertext character) and check that the drill
# turns red. A pass without a negative control proves nothing.
DRILL_TS="${NYX_CLIENT_DRILL_TS:-$ROOT/web/scripts/client-restore-drill.ts}"

FAILED=0
ok()  { printf '  \033[32mOK\033[0m   %s\n' "$1"; }
bad() { printf '  \033[31mGAGAL\033[0m %s\n' "$1"; FAILED=1; }
hdr() { printf '\n== %s ==\n' "$1"; }

CLUSTER_STARTED=0
cleanup() {
  if [ "$CLUSTER_STARTED" = "1" ]; then
    pg_ctl -D "$WORK/data" -m fast stop >/dev/null 2>&1 || true
  fi
  # The cluster holds production data (from the dump); never leave it behind.
  [ -n "${WORK:-}" ] && rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

hdr "1. Perkakas"
missing=0
for tool in initdb pg_ctl psql pg_dump createdb pg_restore; do
  command -v "$tool" >/dev/null 2>&1 || { bad "$tool is not on PATH"; missing=1; }
done
[ -n "$TSX" ] && [ -x "$TSX" ] || { bad "tsx not found (check web/server/node_modules/.bin or PATH; NYX_TSX can override)"; missing=1; }
[ -f "$DRILL_TS" ] || { bad "drill script is missing: $DRILL_TS"; missing=1; }
[ -f "$ROOT/server/.env" ] || { bad "server/.env is missing — need the source DATABASE_URL" ; missing=1; }
[ "$missing" -eq 0 ] && ok "all tools available"
[ "$FAILED" -eq 0 ] || exit 1

# 2. dump
hdr "2. Dump from the source database (same way as the daily backup)"
# Subshell: the `server/.env` variables (63 of them, including PORT and NODE_ENV) must
# not leak into the rest of the script or into the drill postgres process.
SRC_URL="$(cd "$ROOT/server" && set -a && . ./.env && printf '%s' "${DATABASE_URL%%\?*}")"
[ -n "$SRC_URL" ] || { echo "FAILED: DATABASE_URL is empty in server/.env"; exit 1; }

rm -rf "$WORK" && mkdir -p "$WORK"
src_counts=$(psql "$SRC_URL" -At -c \
  'SELECT (SELECT count(*) FROM "User"), (SELECT count(*) FROM "Conversation"), (SELECT count(*) FROM "MailboxItem"), (SELECT count(*) FROM "Device");')
[ -n "$src_counts" ] || { echo "FAILED: cannot read the source database"; exit 1; }
t0=$(date +%s%N)
pg_dump "$SRC_URL" -Fc -f "$WORK/prod.dump" 2>"$WORK/dump.err" || { bad "pg_dump failed: $(cat "$WORK/dump.err")"; exit 1; }
ok "pg_dump $(du -h "$WORK/prod.dump" | cut -f1) in $(( ($(date +%s%N) - t0) / 1000000 )) ms — source: $src_counts (users|conversations|mailboxItems|devices)"

# 3. cluster
hdr "3. Temporary cluster (initdb, not a live database)"
initdb -D "$WORK/data" -U drill --auth=trust --no-instructions >"$WORK/initdb.log" 2>&1 \
  || { bad "initdb failed: $(tail -3 "$WORK/initdb.log")"; exit 1; }
pg_ctl -D "$WORK/data" -l "$WORK/pg.log" \
  -o "-p $DRILL_PORT -k $WORK -c listen_addresses=127.0.0.1" start >"$WORK/pgctl.log" 2>&1
if [ $? -eq 0 ]; then CLUSTER_STARTED=1; ok "cluster up on 127.0.0.1:$DRILL_PORT ($(postgres --version 2>/dev/null || echo postgres))"; else
  bad "cluster failed to start: $(tail -3 "$WORK/pg.log")"; exit 1
fi

# 4. restore
hdr "4. pg_restore into a new database"
createdb -h 127.0.0.1 -p "$DRILL_PORT" -U drill nyx_client_restore_drill || { bad "createdb failed"; exit 1; }
t0=$(date +%s%N)
if pg_restore --no-owner --no-privileges -h 127.0.0.1 -p "$DRILL_PORT" -U drill \
     -d nyx_client_restore_drill "$WORK/prod.dump" >"$WORK/restore.log" 2>&1; then
  ok "pg_restore exit 0 in $(( ($(date +%s%N) - t0) / 1000000 )) ms"
else
  bad "pg_restore failed: $(tail -5 "$WORK/restore.log")"; exit 1
fi
DRILL_URL="postgres://drill@127.0.0.1:$DRILL_PORT/nyx_client_restore_drill"

# 5. fill
hdr "5. Restored content (not just exit 0)"
drl_tables=$(psql "$DRILL_URL" -At -c \
  'SELECT count(*) FROM information_schema.tables WHERE table_schema = $$public$$ AND table_type = $$BASE TABLE$$;')
src_tables=$(psql "$SRC_URL" -At -c \
  'SELECT count(*) FROM information_schema.tables WHERE table_schema = $$public$$ AND table_type = $$BASE TABLE$$;')
[ "$drl_tables" = "$src_tables" ] && ok "tables: $drl_tables (source $src_tables)" || bad "tables: $drl_tables ≠ source $src_tables"
drl_counts=$(psql "$DRILL_URL" -At -c \
  'SELECT (SELECT count(*) FROM "User"), (SELECT count(*) FROM "Conversation"), (SELECT count(*) FROM "MailboxItem"), (SELECT count(*) FROM "Device");')
[ "$drl_counts" = "$src_counts" ] && ok "rows identical to source: $drl_counts" || bad "rows differ: $drl_counts ≠ source $src_counts"

# 6. fixture
hdr "6. Client fixture from the restored dump"
psql "$DRILL_URL" -Atq -o "$WORK/fixture.json" <<'SQL'
SELECT json_build_object(
  'conversations', (
    SELECT coalesce(json_agg(row_to_json(c)), '[]'::json) FROM (
      SELECT c.id, (g."conversationId" IS NOT NULL) AS "isGroup",
             g."encryptedMetadata", c."createdAt"
        FROM "Conversation" c
        LEFT JOIN "GroupState" g ON g."conversationId" = c.id
    ) c),
  'messages', (
    SELECT coalesce(json_agg(row_to_json(m)), '[]'::json) FROM (
      SELECT seq::text AS id,
             (SELECT id FROM "Conversation" ORDER BY "createdAt" LIMIT 1) AS "conversationId",
             NULL::text AS "senderId",
             payload AS content,
             (row_number() OVER (ORDER BY seq))::int AS seq,
             'USER'::text AS type,
             to_char(to_timestamp("createdAtBucket" * 900), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
      FROM "MailboxItem" ORDER BY seq
    ) m),
  'devices', (
    SELECT coalesce(json_agg(row_to_json(d)), '[]'::json) FROM (
      SELECT id, "userId",
             encode("pqPublicKey", 'base64') AS "pqPublicKeyB64",
             encode("signingKeyV2", 'base64') AS "signingKeyV2B64",
             CASE WHEN "encryptedPrivateKey" IS NULL THEN NULL ELSE encode("encryptedPrivateKey", 'base64') END AS "encryptedPrivateKeyB64"
      FROM "Device"
    ) d)
);
SQL
[ -s "$WORK/fixture.json" ] && ok "fixture $(du -h "$WORK/fixture.json" | cut -f1) exported" || { bad "empty fixture"; exit 1; }

# 7. client
hdr "7. Export .nyxbak → wipe → restore (production path)"
if "$TSX" "$DRILL_TS" "$WORK/fixture.json"; then
  ok "client drill passed"
else
  bad "client drill failed (see the output above)"
fi

# 8. summary
hdr "8. Ringkasan"
if [ "$FAILED" -eq 0 ]; then
  printf '\033[32mALL PASSED\033[0m — dump restored, .nyxbak recovered, ids/ciphertext match.\n'
  printf 'Temporary cluster removed (trap).\n'
else
  printf '\033[31mSOMETHING FAILED\033[0m — the cluster may still exist at %s.\n' "$WORK"
fi
exit "$FAILED"
