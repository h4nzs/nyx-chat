#!/usr/bin/env bash
# Copyright (c) 2026 [han]. All rights reserved.
# This file is part of NYX, licensed under the AGPL-3.0.
# For commercial licensing, contact admin@nyx-app.my.id.
# Upstream is vendored (private repo, no `replace` in go.mod), so builds run offline.
# Usage: build.sh | build.sh test [go test args] | NYX_KT_UPSTREAM=<path> build.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

V2_OUT="${NYX_KT_V2_BINARY:-$here/nyx-kt-query-v2}"
V2_AUDITOR_OUT="${NYX_KT_V2_AUDITOR_BINARY:-$here/nyx-kt-auditor-v2}"
V2_INIT_OUT="${NYX_KT_V2_INIT_BINARY:-$here/nyx-kt-v2-init}"
V2_CHECK_OUT="${NYX_KT_V2_CHECK_BINARY:-$here/nyx-kt-v2-check}"
UPSTREAM="${NYX_KT_UPSTREAM:-}"

if [[ -n "$UPSTREAM" ]]; then
  # Pin chase: add a temporary replace, restore it on exit.
  if [[ ! -f "$UPSTREAM/go.mod" ]]; then
    echo "❌ checkout upstream tidak ditemukan di $UPSTREAM" >&2
    echo "   clone lalu checkout commit yang di-pin (docs/32 §32.1)." >&2
    exit 1
  fi
  original_replace="$(grep '^replace github.com/signalapp/keytransparency' go.mod || true)"
  restore_replace() {
    [[ -n "$original_replace" ]] || return 0
    go mod edit -replace "github.com/signalapp/keytransparency=${original_replace##*=> }"
  }
  trap restore_replace EXIT
  go mod edit -replace "github.com/signalapp/keytransparency=$UPSTREAM"
  export GOFLAGS="${GOFLAGS:--mod=mod}"
  echo "ℹ️  mode kejar pin: memakai checkout $UPSTREAM (vendor/ diabaikan)"
else
  if [[ ! -d vendor ]]; then
    echo "❌ vendor/ tidak ada — jalankan 'go mod vendor' terhadap checkout upstream" >&2
    echo "   pada commit pin (docs/32 §32.1), lalu commit hasilnya." >&2
    exit 1
  fi
  export GOFLAGS="${GOFLAGS:--mod=vendor}"
fi

if [[ "${1:-build}" == "test" ]]; then
  shift || true
  go vet ./...
  go test ./... "$@"
  exit 0
fi

go build -o "$V2_OUT" ./cmd/nyx-kt-query-v2
go build -o "$V2_AUDITOR_OUT" ./cmd/nyx-kt-auditor-v2
go build -o "$V2_INIT_OUT" ./cmd/nyx-kt-v2-init
go build -o "$V2_CHECK_OUT" ./cmd/nyx-kt-v2-check
echo "dibangun: $V2_OUT"
echo "dibangun: $V2_AUDITOR_OUT"
echo "dibangun: $V2_INIT_OUT"
echo "dibangun: $V2_CHECK_OUT"
