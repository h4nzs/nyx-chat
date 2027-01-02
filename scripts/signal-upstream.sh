#!/usr/bin/env bash
# Track the Signal upstream without losing the NYX changes.
#
# Why it exists: the Signal code in this repo is not one thing.
#   - `vendor/signal/spqr` is a copy at a pinned commit, unmodified.
#   - `server/kt-query/vendor/` is `go mod vendor` of a module that is private,
#     so it can only be refreshed from a local module checkout.
#   - `packages/keytrans-v2` is a MODIFIED fork of `libsignal/rust/keytrans`.
# Moving a pin is therefore three different jobs. This script makes them visible
# and repeatable instead of a memory exercise.
#
# Usage:
#   scripts/signal-upstream.sh check             # pins in NOTICE vs upstream HEAD
#   scripts/signal-upstream.sh sync-spqr [ref]   # re-vendor spqr at ref (default: upstream HEAD)
#   scripts/signal-upstream.sh merge-fork [ref]  # stage a 3-way merge of libsignal rust/keytrans
#
# `check` is read-only. `sync-spqr` rewrites `vendor/signal/spqr` and then the
# vendor guard FAILS until NOTICE and vendor/README.md name the new pin — on
# purpose, so shipped code never keeps the old attribution. `merge-fork` writes
# only under `build/signal-merge/` and never touches `packages/keytrans-v2`.
#
# Upstream clones live in $SIGNAL_CACHE (default ~/.cache/nyx-signal), so the
# repo still builds from a clean clone and CI never needs a network fetch.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO_ROOT="$(pwd)"
CACHE="${SIGNAL_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/nyx-signal}"

SPQR_URL="https://github.com/signalapp/SparsePostQuantumRatchet"
KT_SERVER_URL="https://github.com/signalapp/key-transparency-server"
KT_AUDITOR_URL="https://github.com/signalapp/key-transparency-auditor"
LIBSIGNAL_URL="https://github.com/signalapp/libsignal"

die() { echo "error: $*" >&2; exit 1; }

# The sha that follows `field` in the NOTICE section whose `Upstream:` line
# contains `key`. NOTICE is the single source of pins; do not duplicate them here.
pin_from_notice() {
  local key="$1" field="$2" pin
  pin="$(awk -v key="$key" -v field="$field" '
    $0 ~ "^Upstream:" && index($0, key) { found = 1 }
    found && $0 ~ "^" field { print $3; exit }
  ' NOTICE)"
  [[ -n "$pin" ]] || die "NOTICE has no '$field' pin for $key"
  printf '%s\n' "$pin"
}

ensure_repo() {
  local name="$1" url="$2"
  if [[ ! -d "$CACHE/$name/.git" ]]; then
    mkdir -p "$CACHE"
    echo "fetching $url (first run)" >&2
    git clone --quiet --filter=blob:none --no-checkout "$url" "$CACHE/$name"
  else
    git -C "$CACHE/$name" fetch --quiet --tags --prune origin
  fi
}

# Resolve a user ref, or the remote default branch, to a full commit sha.
resolve_ref() {
  local name="$1" ref="${2:-}"
  if [[ -z "$ref" ]]; then
    ref="$(git -C "$CACHE/$name" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/master)"
  fi
  git -C "$CACHE/$name" rev-parse --verify --quiet "$ref^{commit}" \
    || die "$name: unknown ref '$ref'"
}

# List commits and the diff size between a pin and a ref, limited to a path
# (empty path = whole repo).
report_distance() {
  local name="$1" pin="$2" ref="$3" path="${4:-}"
  local count
  count="$(git -C "$CACHE/$name" rev-list --count "$pin..$ref" ${path:+-- "$path"})"
  if [[ "$count" == "0" ]]; then
    echo "  up to date"
    return
  fi
  echo "  $count commit(s) behind $ref:"
  git -C "$CACHE/$name" log --oneline --no-decorate "$pin..$ref" ${path:+-- "$path"} \
    | sed 's/^/    /'
  git -C "$CACHE/$name" diff --stat "$pin..$ref" ${path:+-- "$path"} | tail -1 | sed 's/^/    /'
}

cmd_check() {
  local pin ref
  ensure_repo spqr "$SPQR_URL"
  ensure_repo kt-server "$KT_SERVER_URL"
  ensure_repo kt-auditor "$KT_AUDITOR_URL"
  ensure_repo libsignal "$LIBSIGNAL_URL"

  pin="$(pin_from_notice SparsePostQuantumRatchet 'Pinned commit:')"
  ref="$(resolve_ref spqr)"
  echo "spqr (vendor/signal/spqr) pin ${pin:0:12} -> ${ref:0:12}"
  report_distance spqr "$pin" "$ref"

  pin="$(pin_from_notice key-transparency-server 'Pinned commit:')"
  ref="$(resolve_ref kt-server)"
  echo "key-transparency-server (server/kt-query parses the log) pin ${pin:0:12} -> ${ref:0:12}"
  report_distance kt-server "$pin" "$ref"

  pin="$(pin_from_notice key-transparency-auditor 'Pinned commit:')"
  ref="$(resolve_ref kt-auditor)"
  echo "key-transparency-auditor (test vectors) pin ${pin:0:12} -> ${ref:0:12}"
  report_distance kt-auditor "$pin" "$ref"

  pin="$(pin_from_notice libsignal 'Derived from:')"
  ref="$(resolve_ref libsignal)"
  echo "libsignal rust/keytrans (base of packages/keytrans-v2) pin ${pin:0:12} -> ${ref:0:12}"
  report_distance libsignal "$pin" "$ref" rust/keytrans

  echo
  echo "not tracked automatically: github.com/signalapp/keytransparency is a private"
  echo "module; refresh server/kt-query/vendor with 'go mod vendor' from a local checkout."
}

cmd_sync_spqr() {
  local ref dest
  ensure_repo spqr "$SPQR_URL"
  ref="$(resolve_ref spqr "${1:-}")"
  dest="$REPO_ROOT/vendor/signal/spqr"

  rm -rf "$dest"
  mkdir -p "$dest"
  # Same file set as scripts/vendor-signal.sh: upstream commits Cargo.lock, so a
  # copy without it is not a whole copy and the lock can drift from the pin.
  git -C "$CACHE/spqr" archive "$ref" -- \
    Cargo.toml Cargo.lock build.rs LICENSE README.md SECURITY.md hax.py src benches proofs \
    | tar -x -C "$dest"

  cat <<EOF
vendored vendor/signal/spqr at $ref

now, in one change:
  1. NOTICE: set the spqr "Pinned commit:" line to $ref and its "crate version"
     (check-vendor.sh fails while the two disagree)
  2. vendor/README.md: update the spqr row to the same commit (guard also checks this)
  3. packages/spqr-wasm: ./build.sh   (SPQR v1.7.0 changes version negotiation:
     re-run the message-path tests, not only the unit suite)
  4. scripts/wasm-repro-build.sh --update
  5. bash scripts/check-vendor.sh && cd server && pnpm run test
EOF
}

# Three-way merge using git's own merge driver: base = the commit the fork was
# derived from, ours = packages/keytrans-v2, theirs = libsignal at ref.
cmd_merge_fork() {
  local base_pin ref stage ours base theirs
  ensure_repo libsignal "$LIBSIGNAL_URL"
  base_pin="$(pin_from_notice libsignal 'Derived from:')"
  ref="$(resolve_ref libsignal "${1:-}")"
  git -C "$CACHE/libsignal" cat-file -e "$base_pin:rust/keytrans" 2>/dev/null \
    || die "base $base_pin has no rust/keytrans; the fork's provenance in NOTICE is stale"

  stage="$REPO_ROOT/build/signal-merge/keytrans-v2"
  local work
  work="$(mktemp -d)"
  # The local is gone when an EXIT trap runs, so embed the already-expanded path.
  # shellcheck disable=SC2064
  trap "rm -rf -- $(printf '%q' "$work")" EXIT

  ours="$REPO_ROOT/packages/keytrans-v2"
  base="$work/base/rust/keytrans"
  theirs="$work/theirs/rust/keytrans"
  mkdir -p "$work/base" "$work/theirs"
  git -C "$CACHE/libsignal" archive "$base_pin" -- rust/keytrans | tar -x -C "$work/base"
  git -C "$CACHE/libsignal" archive "$ref" -- rust/keytrans | tar -x -C "$work/theirs"

  rm -rf "$stage"
  mkdir -p "$stage"
  (cd "$ours" && tar -c --exclude=target .) | tar -x -C "$stage"

  local base_list theirs_list path clean=0 merged=0 added=0 kept_deleted=0 conflicts=0
  local deleted_conflict=0 both_added=0
  base_list="$(git -C "$CACHE/libsignal" ls-tree -r --name-only "$base_pin" -- rust/keytrans | sed 's|^rust/keytrans/||')"
  theirs_list="$(git -C "$CACHE/libsignal" ls-tree -r --name-only "$ref" -- rust/keytrans | sed 's|^rust/keytrans/||')"

  # Files both versions have: real merge. Files only upstream has: new file,
  # unless the fork added its own. Files only base has: upstream deleted it, so
  # an untouched copy is deleted and a modified copy is reported instead.
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    if ! grep -Fxq "$path" <<<"$theirs_list"; then
      if [[ -e "$stage/$path" ]]; then
        if cmp -s "$stage/$path" "$base/$path"; then
          rm -f "$stage/$path"
        else
          echo "  deleted upstream, changed here: $path"
          deleted_conflict=$((deleted_conflict + 1))
        fi
      fi
      continue
    fi
    if [[ ! -e "$ours/$path" ]]; then
      kept_deleted=$((kept_deleted + 1))
      continue
    fi
    mkdir -p "$(dirname "$stage/$path")"
    if git merge-file -p --diff3 \
        -L "nyx/$path" -L "base/$path" -L "upstream/$path" \
        "$ours/$path" "$base/$path" "$theirs/$path" > "$stage/$path.tmp"; then
      mv "$stage/$path.tmp" "$stage/$path"
      if cmp -s "$ours/$path" "$stage/$path"; then
        clean=$((clean + 1))
      else
        merged=$((merged + 1))
      fi
    else
      mv "$stage/$path.tmp" "$stage/$path"
      echo "  conflict: $path"
      conflicts=$((conflicts + 1))
    fi
  done <<<"$base_list"

  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    grep -Fxq "$path" <<<"$base_list" && continue
    if [[ -e "$ours/$path" ]]; then
      echo "  added on both sides: $path"
      both_added=$((both_added + 1))
      continue
    fi
    mkdir -p "$(dirname "$stage/$path")"
    cp "$theirs/$path" "$stage/$path"
    added=$((added + 1))
  done <<<"$theirs_list"

  echo
  echo "staged merge at build/signal-merge/keytrans-v2"
  echo "  base     $base_pin"
  echo "  upstream $ref"
  echo "  clean $clean, merged $merged, new upstream files $added, kept deleted $kept_deleted"
  echo "  conflicts $conflicts, add/add $both_added, upstream-deleted/edited-here $deleted_conflict"
  echo
  echo "review the diff, then: rsync -a --delete build/signal-merge/keytrans-v2/ packages/keytrans-v2/"
  echo "then rebuild packages/keytrans-wasm-v2/dist, regenerate fixtures (docs/34 §34.3),"
  echo "and update the 'Derived from:' pin in NOTICE to $ref."

  [[ "$conflicts" -eq 0 && "$both_added" -eq 0 && "$deleted_conflict" -eq 0 ]] || exit 1
}

case "${1:-}" in
  check) cmd_check ;;
  sync-spqr) shift; cmd_sync_spqr "$@" ;;
  merge-fork) shift; cmd_merge_fork "$@" ;;
  *)
    sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
