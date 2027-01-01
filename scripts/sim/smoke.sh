#!/usr/bin/env bash
# NYX simulation stack smoke test: prove every service is really alive and the
# network boundaries hold. Not a replacement for E2E; a quick check after
# `scripts/sim/up.sh`.
#
#   bash scripts/sim/smoke.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")
# As in up.sh: `${SIM_*}` is only correct when read from `.sim/env`.
if [[ -f "$ROOT/.sim/env" ]]; then
  COMPOSE+=(--env-file "$ROOT/.sim/env")
fi
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  COMPOSE+=(-f "$ROOT/deploy/sim/docker-compose.split.yml")
  API_HEALTH_URL="http://127.0.0.1:8081/health"
  API_HEALTH_HOST=(-H 'Host: api.localhost')
else
  API_HEALTH_URL="http://localhost:8080/health"
  API_HEALTH_HOST=()
fi

pass=0
fail=0
ok() { printf '  ✅ %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  ❌ %s\n' "$1"; fail=$((fail + 1)); }

echo "— Entry point (nginx → API) —"
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  # Split-origin: the app and the API sit on different origins (app.localhost:8080
  # vs api.localhost:8081). The Host header is set so this does not depend on the
  # host resolving `*.localhost`, which curl does not always map.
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
    ok "app origin does not serve /api (404)"
  else
    bad "app origin /api/health → $code (must be 404 in split mode)"
  fi
else
  if curl -fsS http://localhost:8080/health >/dev/null; then ok "/health"; else bad "/health"; fi
  if curl -fsS http://localhost:8080/ >/dev/null; then ok "web /"; else bad "web /"; fi
fi

echo "— Ingress load-balances two APIs (sticky cookie) —"
for pair in a:server:4000 b:server-b:4000; do
  key="${pair%%:*}"; want="${pair#*:}"
  got="$(curl -fsS -D - -o /dev/null "${API_HEALTH_HOST[@]}" -H "Cookie: nyx_sim_backend=$key" "$API_HEALTH_URL" 2>/dev/null \
    | tr -d '\r' | awk -F': ' 'tolower($1)=="x-nyx-sim-backend"{print $2}' | tail -1)"
  if [[ "$got" == "$want" ]]; then
    ok "cookie $key → $got"
  else
    bad "cookie $key → ${got:-<empty>} (must be $want)"
  fi
done
if curl -fsS -D - -o /dev/null "${API_HEALTH_HOST[@]}" "$API_HEALTH_URL" 2>/dev/null | tr -d '\r' | grep -qiE '^set-cookie: nyx_sim_backend=(a|b)'; then
  ok "request without a cookie gets a sticky cookie"
else
  bad "a request without a cookie got no sticky cookie"
fi

echo "— WebTransport —"
if "${COMPOSE[@]}" exec -T sidecar test -s /certs/transport_cert.der; then
  ok "sidecar cert exists ($("${COMPOSE[@]}" exec -T sidecar sha256sum /certs/transport_cert.der | cut -d' ' -f1 | cut -c1-16)…)"
else
  bad "sidecar cert is missing"
fi
if ss -lun 2>/dev/null | grep -q ':33333'; then ok "UDP 33333 listen"; else bad "UDP 33333 is not listening"; fi

echo "— WSS relay (separate process on core) —"
if "${COMPOSE[@]}" ps --status running --services | grep -qx relay; then
  ok "relay is running"
else
  bad "relay is not running"
fi
# The relay serves socket.io only; every other path is 404, never an Express API.
if "${COMPOSE[@]}" exec -T relay node -e \
  "fetch('http://127.0.0.1:4001/').then(r=>process.exit(r.status===404?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "relay rejects non-/socket.io with 404"
else
  bad "relay does not answer 404 on /"
fi
# A polling handshake through the public ingress proves nginx points at the relay,
# not at an API that already dropped the gateway.
if [[ "${SIM_SPLIT_ORIGIN:-0}" == "1" ]]; then
  handshake="$(curl -fsS -H 'Host: api.localhost' 'http://127.0.0.1:8081/socket.io/?EIO=4&transport=polling' || true)"
else
  handshake="$(curl -fsS 'http://localhost:8080/socket.io/?EIO=4&transport=polling' || true)"
fi
if [[ "$handshake" == 0* ]]; then
  ok "socket.io handshake through ingress → relay"
else
  bad "socket.io handshake did not reach the relay (response: ${handshake:0:40}…)"
fi
# The cutover is only valid when the API really dropped that path; otherwise two
# processes serve the gateway and the smoke test stays green for the wrong reason.
if "${COMPOSE[@]}" exec -T server node -e \
  "fetch('http://127.0.0.1:4000/socket.io/?EIO=4&transport=polling').then(r=>process.exit(r.status===404?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "API no longer serves /socket.io (404)"
else
  bad "API still serves /socket.io — WSS_GATEWAY is not a relay?"
fi

echo "— core-b (B2: API + replica Postgres) —"
if "${COMPOSE[@]}" ps --status running --services | grep -qx postgres-b; then
  recovery="$("${COMPOSE[@]}" exec -T postgres-b psql -U nyx -d nyx -tAc 'select pg_is_in_recovery()' 2>/dev/null | tr -d '[:space:]')"
  if [[ "$recovery" == "t" ]]; then
    ok "postgres-b is standby (pg_is_in_recovery = t)"
  else
    bad "postgres-b is not standby (pg_is_in_recovery = ${recovery:-<empty>})"
  fi
  exp_layer="$("${COMPOSE[@]}" exec -T postgres-b psql -U nyx -d nyx -tAc "select coalesce(status,'none') from pg_stat_wal_receiver" 2>/dev/null | tr -d '[:space:]')"
  [[ "$exp_layer" == "streaming" ]] && ok "postgres-b receives WAL streaming" || bad "postgres-b wal receiver = ${exp_layer:-<empty>}"
else
  bad "postgres-b is not running"
fi
if "${COMPOSE[@]}" exec -T pgbouncer pg_isready -h 127.0.0.1 -p 6432 -U nyx -d nyx >/dev/null 2>&1; then
  ok "pgbouncer :6432 listen"
else
  bad "pgbouncer :6432 is not listening"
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

echo "— OHTTP (separate relay process) —"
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
# The two PIR relays must really be routed, not a 502 from a missing upstream. An
# empty POST may answer 4xx; only 502/504 fail.
for relay in relay-a relay-b; do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$ohttp_host" \
    -H 'content-type: message/ohttp-req' --data-binary '' \
    "$ohttp_base/api/ohttp/$relay")"
  [[ "$code" != "502" && "$code" != "504" ]] && ok "/api/ohttp/$relay → relay is up ($code)" \
    || bad "/api/ohttp/$relay → $code (upstream relay down)"
done

echo "— Preview egress (isolated OHTTP host) —"
if "${COMPOSE[@]}" exec -T ohttp-relay-preview node -e \
  "fetch('http://127.0.0.1:4110/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "ohttp-relay-preview /healthz"
else
  bad "ohttp-relay-preview /healthz"
fi
if "${COMPOSE[@]}" exec -T preview-egress node -e \
  "fetch('http://127.0.0.1:4200/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "preview-egress /healthz"
else
  bad "preview-egress /healthz"
fi
code="$(curl -s -o /dev/null -w '%{http_code}' -H "$ohttp_host" "$ohttp_base/api/ohttp/preview/config")"
[[ "$code" == "200" ]] && ok "/api/ohttp/preview/config → 200" || bad "/api/ohttp/preview/config → $code"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$ohttp_host" \
  -H 'content-type: message/ohttp-req' --data-binary '' \
  "$ohttp_base/api/ohttp/preview/relay")"
[[ "$code" != "502" && "$code" != "504" ]] && ok "/api/ohttp/preview/relay → relay is up ($code)" \
  || bad "/api/ohttp/preview/relay → $code (upstream relay down)"
# The API container must not be able to reach the egress service; only nginx
# (public config) and the preview relay (gateway) share its networks.
if "${COMPOSE[@]}" exec -T server node -e \
  "fetch('http://preview-egress:4200/healthz').then(()=>process.exit(1)).catch(()=>process.exit(0))" >/dev/null 2>&1; then
  ok "API cannot reach preview-egress"
else
  bad "API can reach preview-egress (network isolation broken)"
fi
if "${COMPOSE[@]}" exec -T preview-egress node -e \
  "fetch('http://redis:6379').then(()=>process.exit(1)).catch(()=>process.exit(0))" >/dev/null 2>&1; then
  ok "preview-egress cannot reach redis"
else
  bad "preview-egress can reach redis (network isolation broken)"
fi
# The plain gateway endpoint must reject a caller without the relay token.
if "${COMPOSE[@]}" exec -T preview-egress node -e \
  "fetch('http://127.0.0.1:4200/gateway',{method:'POST',body:Buffer.from([1])}).then(async r=>process.exit(r.status===403?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  ok "preview-egress /gateway rejects calls without relay token"
else
  bad "preview-egress /gateway did not reject an untagged call"
fi

echo "— PIR (two sidecars) —"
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
# The two shares must use different relays. Otherwise one relay sees q1 XOR q2 and
# the search index is open.
pir_relays="$("${COMPOSE[@]}" exec -T web printenv VITE_PIR_RELAYS 2>/dev/null || true)"
if [[ "$pir_relays" == *relay-a* && "$pir_relays" == *relay-b* ]]; then
  ok "VITE_PIR_RELAYS uses two different relays"
else
  bad "VITE_PIR_RELAYS is not two relays: ${pir_relays:-<empty>}"
fi

# Mirrors the production profile guard in deploy.yml: the sim stack must keep the
# privacy flags on, otherwise a smoke pass could hide a production profile drift.
for flag in OHTTP_ENABLED PIR_ENABLED PIR_OPRF_ENABLED; do
  value="$("${COMPOSE[@]}" exec -T server printenv "$flag" 2>/dev/null | tr -d '[:space:]' || true)"
  [[ "$value" == "1" ]] && ok "server $flag=1" || bad "server $flag=${value:-<empty>} (must be 1)"
done
for flag in VITE_OHTTP_ENABLED VITE_PIR_ENABLED VITE_PIR_OPRF_ENABLED; do
  value="$("${COMPOSE[@]}" exec -T web printenv "$flag" 2>/dev/null | tr -d '[:space:]' || true)"
  [[ "$value" == "1" ]] && ok "web $flag=1" || bad "web $flag=${value:-<empty>} (must be 1)"
done
# 200 = manifest summary; 401 = route mounted with an active-session gate (curl has
# no session); 404 = sidecar alive but the index is not built yet (the 3-minute job).
[[ "$code" == "200" || "$code" == "401" || "$code" == "404" ]] && ok "/api/pir/a/manifest → $code" || bad "/api/pir/a/manifest → $code"

echo "— Key Transparency v2 —"
if "${COMPOSE[@]}" exec -T kt-query curl -fsS http://127.0.0.1:8089/healthz >/dev/null; then
  ok "kt-query /healthz"
else
  bad "kt-query /healthz"
fi
if "${COMPOSE[@]}" ps --status running --services | grep -qx kt-auditor; then
  ok "kt-auditor (Go) is running"
else
  bad "kt-auditor (Go) is not running"
fi
if "${COMPOSE[@]}" ps --status running --services | grep -qx kt-auditor-java; then
  ok "kt-auditor-java is running"
else
  bad "kt-auditor-java is not running"
fi

# The ported upstream cmd/kt-client v2 is shipped in the kt image. Exercise the
# read/gRPC path and write one distinguished entry so both auditors have
# something to verify and sign during the wait below.
if "${COMPOSE[@]}" exec -T kt-query nyx-kt-client-v2 -query-addr http://127.0.0.1:8089 tree-size \
    2>/dev/null | grep -q '^Tree Size:'; then
  ok "nyx-kt-client-v2 tree-size"
else
  bad "nyx-kt-client-v2 tree-size"
fi
go_before="$("${COMPOSE[@]}" logs --no-color kt-auditor 2>/dev/null | grep -c 'tree head SENT' || true)"
java_before="$("${COMPOSE[@]}" logs --no-color kt-auditor-java 2>/dev/null | grep -c 'tree head SENT' || true)"
if "${COMPOSE[@]}" exec -T kt-query nyx-kt-client-v2 -test-addr 127.0.0.1:8088 \
    update distinguished "$(date +%s)" >/dev/null 2>&1; then
  ok "nyx-kt-client-v2 update distinguished"
else
  bad "nyx-kt-client-v2 update distinguished"
fi

# Accepting an auditor head requires the Java fork's ML-DSA-65 context
# signature to verify at the Go log. Do not treat "running" as enough: require
# a NEW `tree head SENT` line after the update above (the state is stored only
# after SetAuditorHead succeeds).
for svc in kt-auditor kt-auditor-java; do
  if [[ "$svc" == kt-auditor ]]; then
    state_path=/state/state.json; before="${go_before:-0}"
  else
    state_path=/state/state.pb; before="${java_before:-0}"
  fi
  signed=0
  for _ in $(seq 1 90); do
    count="$("${COMPOSE[@]}" logs --no-color "$svc" 2>/dev/null | grep -c 'tree head SENT' || true)"
    if [[ "${count:-0}" -gt "$before" ]] \
      && "${COMPOSE[@]}" exec -T "$svc" test -s "$state_path" >/dev/null 2>&1; then
      signed=1
      break
    fi
    sleep 1
  done
  if [[ "$signed" == "1" ]]; then
    ok "$svc signed and stored a new accepted tree head"
  else
    bad "$svc did not store a new signed tree head after the update (state $state_path)"
  fi
done
if "${COMPOSE[@]}" exec -T kt-auditor-java curl -fsS http://127.0.0.1:9469/metrics 2>/dev/null \
  | grep -q '^nyx_kt_auditor_rounds_total{result="ok"}'; then
  ok "kt-auditor-java /metrics (loopback)"
else
  bad "kt-auditor-java /metrics did not expose completed rounds"
fi

echo "— TURN (coturn, host network) —"
if ss -lun 2>/dev/null | grep -q ':3478'; then ok "UDP 3478 listen"; else bad "UDP 3478 is not listening"; fi

echo "— Host-group (tier 5-host + core-b + auditor-java + egress, docs/10 §10.1.1) —"
expect_host() {
  local svc="$1" want="$2" cid got
  cid="$("${COMPOSE[@]}" ps -q "$svc" | head -1)"
  if [[ -z "$cid" ]]; then
    bad "$svc is not running (label ${want} not checked)"
    return
  fi
  got="$(docker inspect -f '{{ index .Config.Labels "nyx.host" }}' "$cid")"
  if [[ "$got" == "$want" ]]; then
    ok "$svc → nyx.host=$want"
  else
    bad "$svc → nyx.host=${got:-<empty>} (must be $want)"
  fi
}
for svc in postgres pgbouncer pgbouncer-exporter redis redis-ha sentinel-a relay server web edge; do expect_host "$svc" core; done
for svc in postgres-b redis-b sentinel-b server-b; do expect_host "$svc" core-b; done
# The third Sentinel sits outside the two database hosts on purpose: an odd quorum
# must stay a majority when one database host dies.
expect_host sentinel-c kt
for svc in ohttp-relay ohttp-relay-a sidecar coturn; do expect_host "$svc" edge; done
expect_host ohttp-relay-b pir-b-ops
expect_host ohttp-relay-preview edge
expect_host preview-egress egress
expect_host kt-query kt
expect_host pir-a pir-a
expect_host kt-auditor-java auditor-java
for svc in pir-b kt-auditor; do expect_host "$svc" pir-b-ops; done

# The auditor may receive its own key only, never the log directory. If the `ktdata`
# mount comes back, the auditor can read the log signing key and config, and
# "independent third party" is a claim again.
if "${COMPOSE[@]}" exec -T kt-auditor test -e /kt/tree/tree.db >/dev/null 2>&1; then
  bad "kt-auditor can see /kt/tree (ktdata mount leaks)"
else
  ok "kt-auditor does not mount ktdata"
fi
if "${COMPOSE[@]}" exec -T kt-auditor test -s /kt-auditor-key/auditor.key >/dev/null 2>&1; then
  ok "kt-auditor has its own auditor key"
else
  bad "kt-auditor did not find /kt-auditor-key/auditor.key"
fi
# The Java auditor is on another host and must not see ktdata either; its key
# must be different from the Go auditor's key.
if "${COMPOSE[@]}" exec -T kt-auditor-java test -e /kt/tree/tree.db >/dev/null 2>&1; then
  bad "kt-auditor-java can see /kt/tree (ktdata mount leaks)"
else
  ok "kt-auditor-java does not mount ktdata"
fi
if "${COMPOSE[@]}" exec -T kt-auditor-java test -s /kt-auditor-java-key/auditor.key >/dev/null 2>&1; then
  ok "kt-auditor-java has its own auditor key"
else
  bad "kt-auditor-java did not find /kt-auditor-java-key/auditor.key"
fi
go_key="$("${COMPOSE[@]}" exec -T kt-auditor sha256sum /kt-auditor-key/auditor.key 2>/dev/null | cut -d' ' -f1)"
java_key="$("${COMPOSE[@]}" exec -T kt-auditor-java sha256sum /kt-auditor-java-key/auditor.key 2>/dev/null | cut -d' ' -f1)"
if [[ -n "$go_key" && -n "$java_key" && "$go_key" != "$java_key" ]]; then
  ok "Go and Java auditors have different keys"
else
  bad "Go and Java auditor keys are missing or identical"
fi

# The two PIR servers must not share a shard volume. Production fills each sidecar
# through POST /admin/rebuild, never through a shared filesystem.
if "${COMPOSE[@]}" exec -T pir-a test ! -e /shards/b >/dev/null 2>&1; then
  ok "pir-a does not see shard B"
else
  bad "pir-a can see shard B (shared PIR volume)"
fi
if "${COMPOSE[@]}" exec -T pir-b test ! -e /shards/a >/dev/null 2>&1; then
  ok "pir-b does not see shard A"
else
  bad "pir-b can see shard A (shared PIR volume)"
fi

echo "— Network isolation —"
if "${COMPOSE[@]}" exec -T web getent hosts postgres >/dev/null 2>&1 \
  || "${COMPOSE[@]}" exec -T web getent hosts redis >/dev/null 2>&1; then
  bad "web can reach Postgres/Redis (network boundary leaks)"
else
  ok "web cannot reach Postgres/Redis"
fi

echo ""
echo "Result: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
