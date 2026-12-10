#!/usr/bin/env bash
# =============================================================================
# NYX — smoke stack simulasi: buktikan setiap layanan benar-benar hidup dan
# batas jaringan berlaku. Bukan pengganti E2E; ini pemeriksaan cepat setelah
# `scripts/sim/up.sh`.
#
#   bash scripts/sim/smoke.sh
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")
# Sama seperti up.sh: `${SIM_*}` hanya benar bila dibaca dari `.sim/env`.
if [[ -f "$ROOT/.sim/env" ]]; then
  COMPOSE+=(--env-file "$ROOT/.sim/env")
fi
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  COMPOSE+=(-f "$ROOT/deploy/sim/docker-compose.split.yml")
fi

pass=0
fail=0
ok() { printf '  ✅ %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  ❌ %s\n' "$1"; fail=$((fail + 1)); }

echo "— Entry point (nginx → API) —"
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  # Split-origin: aplikasi dan API di origin berbeda (app.localhost:8080 vs
  # api.localhost:8081). Header Host dipakai supaya tidak bergantung pada
  # resolusi `*.localhost` di host (curl tidak selalu memetakannya).
  if curl -fsS -H 'Host: app.localhost' http://127.0.0.1:8080/ >/dev/null; then
    ok "app.localhost:8080 /";
  else
    bad "app.localhost:8080 /";
  fi
  if curl -fsS -H 'Host: api.localhost' http://127.0.0.1:8081/health >/dev/null; then
    ok "api.localhost:8081 /health";
  else
    bad "api.localhost:8081 /health";
  fi
  code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: app.localhost' http://127.0.0.1:8080/api/health)"
  if [[ "$code" == "404" ]]; then
    ok "app origin tidak melayani /api (404)"
  else
    bad "app origin /api/health → $code (harus 404 di mode split)"
  fi
else
  if curl -fsS http://localhost:8080/health >/dev/null; then ok "/health"; else bad "/health"; fi
  if curl -fsS http://localhost:8080/ >/dev/null; then ok "web /"; else bad "web /"; fi
fi

echo "— Ingress load-balance dua API (sticky cookie) —"
for pair in a:server:4000 b:server-b:4000; do
  key="${pair%%:*}"; want="${pair#*:}"
  got="$(curl -fsS -D - -o /dev/null -H "Cookie: nyx_sim_backend=$key" http://localhost:8080/health 2>/dev/null \
    | tr -d '\r' | awk -F': ' 'tolower($1)=="x-nyx-sim-backend"{print $2}' | tail -1)"
  if [[ "$got" == "$want" ]]; then
    ok "cookie $key → $got"
  else
    bad "cookie $key → ${got:-<kosong>} (harus $want)"
  fi
done
if curl -fsS -D - -o /dev/null http://localhost:8080/health 2>/dev/null | tr -d '\r' | grep -qiE '^set-cookie: nyx_sim_backend=(a|b)'; then
  ok "request tanpa cookie diberi cookie sticky"
else
  bad "request tanpa cookie tidak mendapat cookie sticky"
fi

echo "— WebTransport —"
if "${COMPOSE[@]}" exec -T sidecar test -s /certs/transport_cert.der; then
  ok "sidecar cert ada ($("${COMPOSE[@]}" exec -T sidecar sha256sum /certs/transport_cert.der | cut -d' ' -f1 | cut -c1-16)…)"
else
  bad "sidecar cert tidak ada"
fi
if ss -lun 2>/dev/null | grep -q ':33333'; then ok "UDP 33333 listen"; else bad "UDP 33333 tidak listen"; fi

echo "— WSS relay (proses terpisah di core) —"
if "${COMPOSE[@]}" ps --status running --services | grep -qx relay; then
  ok "relay berjalan"
else
  bad "relay tidak berjalan"
fi
# Relay hanya boleh melayani socket.io; path lain 404 (bukan API Express).
if "${COMPOSE[@]}" exec -T relay node -e \
  "fetch('http://127.0.0.1:4001/').then(r=>process.exit(r.status===404?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "relay menolak non-/socket.io dengan 404"
else
  bad "relay tidak menjawab 404 di /"
fi
# Handshake polling lewat ingress publik membuktikan nginx mengarah ke relay,
# bukan ke API yang sudah melepas gateway.
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  handshake="$(curl -fsS -H 'Host: api.localhost' 'http://127.0.0.1:8081/socket.io/?EIO=4&transport=polling' || true)"
else
  handshake="$(curl -fsS 'http://localhost:8080/socket.io/?EIO=4&transport=polling' || true)"
fi
if [[ "$handshake" == 0* ]]; then
  ok "socket.io handshake lewat ingress → relay"
else
  bad "socket.io handshake tidak mencapai relay (respons: ${handshake:0:40}…)"
fi
# Cutover hanya sah bila API benar-benar melepas path itu; kalau tidak, dua
# proses bisa sama-sama melayani gateway dan smoke tetap hijau secara palsu.
if "${COMPOSE[@]}" exec -T server node -e \
  "fetch('http://127.0.0.1:4000/socket.io/?EIO=4&transport=polling').then(r=>process.exit(r.status===404?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "API tidak lagi melayani /socket.io (404)"
else
  bad "API masih melayani /socket.io — WSS_GATEWAY bukan relay?"
fi

echo "— core-b (B2: API + replica Postgres) —"
if "${COMPOSE[@]}" ps --status running --services | grep -qx postgres-b; then
  recovery="$("${COMPOSE[@]}" exec -T postgres-b psql -U nyx -d nyx -tAc 'select pg_is_in_recovery()' 2>/dev/null | tr -d '[:space:]')"
  if [[ "$recovery" == "t" ]]; then
    ok "postgres-b adalah standby (pg_is_in_recovery = t)"
  else
    bad "postgres-b bukan standby (pg_is_in_recovery = ${recovery:-<kosong>})"
  fi
  exp_layer="$("${COMPOSE[@]}" exec -T postgres-b psql -U nyx -d nyx -tAc "select coalesce(status,'none') from pg_stat_wal_receiver" 2>/dev/null | tr -d '[:space:]')"
  [[ "$exp_layer" == "streaming" ]] && ok "postgres-b menerima WAL streaming" || bad "postgres-b wal receiver = ${exp_layer:-<kosong>}"
else
  bad "postgres-b tidak berjalan"
fi
if "${COMPOSE[@]}" exec -T pgbouncer pg_isready -h 127.0.0.1 -p 6432 -U nyx -d nyx >/dev/null 2>&1; then
  ok "pgbouncer :6432 listen"
else
  bad "pgbouncer :6432 tidak listen"
fi
if "${COMPOSE[@]}" exec -T server node -e \
  "fetch('http://pgbouncer-exporter:9127/metrics').then(async r=>process.exit(r.ok && (await r.text()).includes('pgbouncer_pools_client_waiting_connections') ? 0 : 1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "pgbouncer-exporter /metrics (SHOW POOLS)"
else
  bad "pgbouncer-exporter /metrics"
fi
if "${COMPOSE[@]}" exec -T server-b node -e \
  "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "server-b /health"
else
  bad "server-b /health"
fi

echo "— Redis HA (replica + 3 Sentinels + HAProxy, docs/44 §44.3.2) —"
if "${COMPOSE[@]}" ps --status running --services | grep -qx redis-b; then
  role="$("${COMPOSE[@]}" exec -T redis-b redis-cli INFO replication 2>/dev/null | tr -d '\r' | sed -n 's/^role://p')"
  [[ "$role" == "slave" ]] && ok "redis-b is a replica (role=slave)" || bad "redis-b role=${role:-<empty>} (must be slave)"
else
  bad "redis-b is not running"
fi
for svc in sentinel-a sentinel-b sentinel-c; do
  if "${COMPOSE[@]}" ps --status running --services | grep -qx "$svc"; then
    ok "$svc is running"
  else
    bad "$svc is not running"
  fi
done
quorum="$("${COMPOSE[@]}" exec -T sentinel-a redis-cli -p 26379 SENTINEL ckquorum nyx-redis 2>/dev/null | tr -d '\r')"
[[ "$quorum" == *"OK 3 usable"* ]] && ok "Sentinel quorum 3/3" || bad "Sentinel quorum: ${quorum:-<empty>}"
# The value is a name (`redis`) or a fixed address after a promotion; what
# matters is that a Sentinel names one master, not nothing.
master="$("${COMPOSE[@]}" exec -T sentinel-a redis-cli -p 26379 SENTINEL get-master-addr-by-name nyx-redis 2>/dev/null | head -1 | tr -d '\r')"
[[ -n "$master" ]] && ok "Sentinel names a master ($master)" || bad "Sentinel has no master"
# The application endpoint is not a Redis instance, so a master change does not
# change REDIS_URL. `PING` proves HAProxy forwards to the node with role master.
if [[ "$("${COMPOSE[@]}" exec -T redis redis-cli -h redis-ha ping 2>/dev/null | tr -d '\r')" == "PONG" ]]; then
  ok "redis-ha (HAProxy) answers PING"
else
  bad "redis-ha does not answer PING"
fi

echo "— OHTTP (relay proses terpisah) —"
for svc in ohttp-relay ohttp-relay-a ohttp-relay-b; do
  if "${COMPOSE[@]}" exec -T "$svc" node -e \
    "fetch('http://127.0.0.1:4100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    ok "$svc /healthz"
  else
    bad "$svc /healthz"
  fi
done
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  ohttp_base='http://127.0.0.1:8081'
  ohttp_host='Host: api.localhost'
else
  ohttp_base='http://localhost:8080'
  ohttp_host='Host: localhost'
fi
code="$(curl -s -o /dev/null -w '%{http_code}' -H "$ohttp_host" "$ohttp_base/api/ohttp/config")"
[[ "$code" == "200" ]] && ok "/api/ohttp/config → 200" || bad "/api/ohttp/config → $code"
# Dua relay PIR harus benar-benar ter-route, bukan 502 karena nginx menunjuk
# upstream yang tidak ada. POST kosong boleh 4xx — yang penting bukan 502/504.
for relay in relay-a relay-b; do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$ohttp_host" \
    -H 'content-type: message/ohttp-req' --data-binary '' \
    "$ohttp_base/api/ohttp/$relay")"
  [[ "$code" != "502" && "$code" != "504" ]] && ok "/api/ohttp/$relay → relay hidup ($code)" \
    || bad "/api/ohttp/$relay → $code (upstream relay mati)"
done

echo "— PIR (dua sidecar) —"
for role in a b; do
  if "${COMPOSE[@]}" exec -T "pir-$role" curl -fsS "http://127.0.0.1:$([[ $role == a ]] && echo 9470 || echo 9471)/health" >/dev/null; then
    ok "pir-$role /health"
  else
    bad "pir-$role /health"
  fi
done
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.localhost' http://127.0.0.1:8081/api/pir/a/manifest)"
else
  code="$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8080/api/pir/a/manifest)"
fi
# Dua share harus memakai relay berbeda; kalau tidak, satu relay bisa melihat
# q1 ⊕ q2 dan indeks pencarian terbuka (docs/42 §42.7).
pir_relays="$("${COMPOSE[@]}" exec -T web printenv VITE_PIR_RELAYS 2>/dev/null || true)"
if [[ "$pir_relays" == *relay-a* && "$pir_relays" == *relay-b* ]]; then
  ok "VITE_PIR_RELAYS memakai dua relay berbeda"
else
  bad "VITE_PIR_RELAYS bukan dua relay: ${pir_relays:-<kosong>}"
fi
# 200 = ringkasan manifest; 401 = rute ter-mount dan gerbang sesi aktif (curl
# tanpa sesi); 404 = sidecar hidup tetapi index belum dibangun (job 3 menit).
[[ "$code" == "200" || "$code" == "401" || "$code" == "404" ]] && ok "/api/pir/a/manifest → $code" || bad "/api/pir/a/manifest → $code"

echo "— Key Transparency v2 —"
if "${COMPOSE[@]}" exec -T kt-query curl -fsS http://127.0.0.1:8089/healthz >/dev/null; then
  ok "kt-query /healthz"
else
  bad "kt-query /healthz"
fi
if "${COMPOSE[@]}" ps --status running --services | grep -qx kt-auditor; then
  ok "kt-auditor berjalan"
else
  bad "kt-auditor tidak berjalan"
fi

echo "— TURN (coturn, host network) —"
if ss -lun 2>/dev/null | grep -q ':3478'; then ok "UDP 3478 listen"; else bad "UDP 3478 tidak listen"; fi

echo "— Host-group (tier 5-host + core-b, docs/43 §43.6.4) —"
expect_host() {
  local svc="$1" want="$2" cid got
  cid="$("${COMPOSE[@]}" ps -q "$svc" | head -1)"
  if [[ -z "$cid" ]]; then
    bad "$svc tidak berjalan (label ${want} tidak diperiksa)"
    return
  fi
  got="$(docker inspect -f '{{ index .Config.Labels "nyx.host" }}' "$cid")"
  if [[ "$got" == "$want" ]]; then
    ok "$svc → nyx.host=$want"
  else
    bad "$svc → nyx.host=${got:-<kosong>} (harus $want)"
  fi
}
for svc in postgres pgbouncer pgbouncer-exporter redis redis-ha sentinel-a relay server web edge; do expect_host "$svc" core; done
for svc in postgres-b redis-b sentinel-b server-b; do expect_host "$svc" core-b; done
# The third Sentinel sits outside the two database hosts on purpose: an odd
# quorum must stay a majority when one database host dies (docs/44 §44.3.5).
expect_host sentinel-c kt
for svc in ohttp-relay ohttp-relay-a sidecar coturn; do expect_host "$svc" edge; done
expect_host ohttp-relay-b pir-b-ops
expect_host kt-query kt
expect_host pir-a pir-a
for svc in pir-b kt-auditor; do expect_host "$svc" pir-b-ops; done

# Auditor hanya boleh menerima kunci auditor, bukan direktori log. Kalau mount
# `ktdata` kembali muncul, auditor bisa membaca signing key/config log dan
# "pihak ketiga independen" kembali menjadi klaim.
if "${COMPOSE[@]}" exec -T kt-auditor test -e /kt/tree/tree.db >/dev/null 2>&1; then
  bad "kt-auditor bisa melihat /kt/tree (mount ktdata bocor)"
else
  ok "kt-auditor tidak me-mount ktdata"
fi
if "${COMPOSE[@]}" exec -T kt-auditor test -s /kt-auditor-key/auditor.key >/dev/null 2>&1; then
  ok "kt-auditor punya kunci auditor sendiri"
else
  bad "kt-auditor tidak menemukan /kt-auditor-key/auditor.key"
fi

# Dua server PIR tidak boleh berbagi volume shard; produksi mengisi tiap sidecar
# lewat POST /admin/rebuild, bukan filesystem bersama (docs/42).
if "${COMPOSE[@]}" exec -T pir-a test ! -e /shards/b >/dev/null 2>&1; then
  ok "pir-a tidak melihat shard B"
else
  bad "pir-a bisa melihat shard B (volume PIR dibagi)"
fi
if "${COMPOSE[@]}" exec -T pir-b test ! -e /shards/a >/dev/null 2>&1; then
  ok "pir-b tidak melihat shard A"
else
  bad "pir-b bisa melihat shard A (volume PIR dibagi)"
fi

echo "— Isolasi jaringan —"
if "${COMPOSE[@]}" exec -T web getent hosts postgres >/dev/null 2>&1 \
  || "${COMPOSE[@]}" exec -T web getent hosts redis >/dev/null 2>&1; then
  bad "web bisa menjangkau Postgres/Redis (batas jaringan bocor)"
else
  ok "web tidak bisa menjangkau Postgres/Redis"
fi

echo ""
echo "Hasil: $pass lulus, $fail gagal"
[[ "$fail" -eq 0 ]]
