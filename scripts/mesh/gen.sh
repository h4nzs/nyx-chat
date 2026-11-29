#!/usr/bin/env bash
# =============================================================================
# NYX — pembangkit config WireGuard (wg0) + nftables untuk mesh 10.44.0.0/24.
#
#   bash scripts/mesh/gen.sh                 # tulis ke build/mesh/<host>/
#   bash scripts/mesh/gen.sh --keys          # + kunci privat baru (butuh `wg`)
#   bash scripts/mesh/gen.sh --host edge     # satu host saja
#
# Sumber kebenaran: `scripts/mesh/hosts.tsv` (alamat/port publik) dan
# `scripts/mesh/links.tsv` (siapa boleh menghubungi siapa). Doktrin topologi:
# docs/10 §10.1.1 dan docs/43 §43.6.4.
#
# Skrip ini HANYA menulis berkas. Ia tidak memasang kunci ke host, tidak
# menjalankan `wg-quick`/`nft`, tidak menyentuh firewall yang sedang hidup, dan
# tidak mengatur sysctl/NAT. Lihat scripts/mesh/README.md.
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
HOSTS_FILE="$HERE/hosts.tsv"
LINKS_FILE="$HERE/links.tsv"
OUT="$ROOT/build/mesh"
GEN_KEYS=0
ONLY_HOST=""

usage() {
  cat <<'EOF'
Pakai: bash scripts/mesh/gen.sh [--out DIR] [--keys] [--host NAMA]

  --out DIR     direktori keluaran (default <repo>/build/mesh, gitignored)
  --keys        buat kunci privat WireGuard dengan `wg genkey` (mode 0600)
                dan tulis `pubkeys.txt` untuk didistribusikan antar-host
  --host NAMA   hasilkan hanya satu host
  -h, --help    tampilkan bantuan ini
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="${2:?--out butuh sebuah direktori}"; shift 2 ;;
    --keys) GEN_KEYS=1; shift ;;
    --host) ONLY_HOST="${2:?--host butuh nama host}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "❌ argumen tidak dikenal: $1" >&2; usage >&2; exit 2 ;;
  esac
done

die() { echo "❌ $*" >&2; exit 1; }

[[ -f "$HOSTS_FILE" ]] || die "inventaris hilang: $HOSTS_FILE"
[[ -f "$LINKS_FILE" ]] || die "matriks link hilang: $LINKS_FILE"
if [[ "$GEN_KEYS" == "1" ]] && ! command -v wg >/dev/null 2>&1; then
  die '--keys butuh wireguard-tools (wg genkey); pasang paket wireguard-tools'
fi

# --- baca inventaris ---------------------------------------------------------
declare -a H_NAME=() H_ADDR=() H_PUBIP=() H_PORT=() H_TCP=() H_UDP=() H_NOTE=()
declare -A ADDR_OF=()

while IFS=$'\t' read -r name addr pubip port tcp udp note; do
  [[ -z "${name// /}" || "$name" == \#* ]] && continue
  [[ -n "${addr:-}" ]] || die "baris inventaris tanpa alamat: $name"
  [[ "$addr" =~ ^10\.44\.0\.([0-9]{1,3})$ ]] || die "$name: alamat WG harus 10.44.0.0/24, dapat '$addr'"
  local_octet="${BASH_REMATCH[1]}"
  (( 10#$local_octet >= 1 && 10#$local_octet <= 254 )) || die "$name: oktet terakhir $local_octet tidak sah"
  [[ -z "${ADDR_OF[$name]:-}" ]] || die "host ganda: $name"
  [[ -z "${ADDR_OF[$addr]:-}" ]] || die "alamat ganda: $addr ($name dan ${ADDR_OF[$addr]})"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || die "$name: wg_port tidak sah: '$port'"
  [[ "$pubip" == "-" || "$pubip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
    || die "$name: public_ip harus IPv4 atau '-': '$pubip'"
  for spec in "$tcp" "$udp"; do
    [[ "$spec" == "-" ]] && continue
    [[ "$spec" =~ ^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$ ]] \
      || die "$name: daftar port tidak sah: '$spec'"
  done

  H_NAME+=("$name"); H_ADDR+=("$addr"); H_PUBIP+=("$pubip"); H_PORT+=("$port")
  H_TCP+=("$tcp"); H_UDP+=("$udp"); H_NOTE+=("${note:-}")
  ADDR_OF["$name"]="$addr"
  ADDR_OF["$addr"]="$name"
done < "$HOSTS_FILE"

(( ${#H_NAME[@]} >= 2 )) || die "inventaris butuh minimal dua host"

if [[ -n "$ONLY_HOST" ]]; then
  found=0
  for h in "${H_NAME[@]}"; do [[ "$h" == "$ONLY_HOST" ]] && found=1; done
  (( found )) || die "host '$ONLY_HOST' tidak ada di $HOSTS_FILE"
fi

# --- baca matriks link -------------------------------------------------------
# Aturan dikumpulkan per host tujuan: LINKS_TCP[dst]="addrA:ports addrB:ports …"
declare -A LINKS_TCP=() LINKS_UDP=()

while IFS=$'\t' read -r src dst proto ports note; do
  [[ -z "${src// /}" || "$src" == \#* ]] && continue
  [[ -n "${ADDR_OF[$src]:-}" && -n "${ADDR_OF[$dst]:-}" ]] \
    || die "link menunjuk host tak dikenal: $src -> $dst"
  [[ "$src" != "$dst" ]] || die "link ke diri sendiri: $src"
  [[ "$ports" =~ ^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$ ]] \
    || die "link $src->$dst: port tidak sah: '$ports'"
  case "$proto" in
    tcp)      LINKS_TCP["$dst"]+="${ADDR_OF[$src]}:$ports:$note"$'\n' ;;
    udp)      LINKS_UDP["$dst"]+="${ADDR_OF[$src]}:$ports:$note"$'\n' ;;
    tcp,udp)  LINKS_TCP["$dst"]+="${ADDR_OF[$src]}:$ports:$note"$'\n'
              LINKS_UDP["$dst"]+="${ADDR_OF[$src]}:$ports:$note"$'\n' ;;
    *) die "link $src->$dst: proto harus tcp|udp|tcp,udp, dapat '$proto'" ;;
  esac
done < "$LINKS_FILE"

# --- kunci -------------------------------------------------------------------
KEYS_DIR="$OUT/keys"
PUBKEYS_FILE="$OUT/pubkeys.txt"
declare -A PRIVKEY=() PUBKEY=()

if [[ "$GEN_KEYS" == "1" ]]; then
  mkdir -p "$KEYS_DIR"
  chmod 700 "$OUT" "$KEYS_DIR"
  for h in "${H_NAME[@]}"; do
    keyfile="$KEYS_DIR/$h.key"
    if [[ ! -s "$keyfile" ]]; then
      umask 077
      wg genkey > "$keyfile"
      echo "🔑 kunci privat baru: $keyfile"
    fi
    chmod 600 "$keyfile"
    PRIVKEY["$h"]="$(<"$keyfile")"
    PUBKEY["$h"]="$(wg pubkey < "$keyfile")"
  done
  {
    echo "# NYX mesh — kunci publik WireGuard per host (docs/10 §10.1.1)"
    echo "# Dihasilkan $(date -u +%Y-%m-%dT%H:%M:%SZ) oleh scripts/mesh/gen.sh --keys."
    echo "# Bagikan HANYA kunci publik; kunci privat ada di keys/<host>.key (0600)."
    for h in "${H_NAME[@]}"; do printf '%s\t%s\n' "$h" "${PUBKEY[$h]}"; done
  } > "$PUBKEYS_FILE"
  chmod 644 "$PUBKEYS_FILE"
fi

# Placeholder yang sengaja tidak bisa dipakai: salah tempel langsung terlihat.
placeholder_pub() {
  local up="${1^^}"
  printf 'REPLACE_WITH_%s_PUBLIC_KEY' "${up//-/_}"
}
placeholder_priv() { printf 'REPLACE_WITH_PRIVATE_KEY'; }

# --- pembangkit --------------------------------------------------------------
emit_wg() {
  local name="$1" i="$2"
  local priv peer j ppub
  priv="${PRIVKEY[$name]:-$(placeholder_priv)}"

  {
    cat <<EOF
# NYX mesh — wg0 untuk host \`$name\` (${H_ADDR[$i]})
# ${H_NOTE[$i]}
# Dibangkitkan scripts/mesh/gen.sh dari scripts/mesh/{hosts,links}.tsv.
# Jangan edit manual: ubah inventarisnya lalu bangkitkan ulang.
# Doktrin: docs/10 §10.1.1.
[Interface]
Address = ${H_ADDR[$i]}/32
ListenPort = ${H_PORT[$i]}
PrivateKey = $priv
# MTU = 1420   # aktifkan bila jalur publik memakai PPPoE/MTU < 1500

EOF

    for j in "${!H_NAME[@]}"; do
      (( j == i )) && continue
      peer="${H_NAME[$j]}"
      ppub="${PUBKEY[$peer]:-$(placeholder_pub "$peer")}"
      echo "[Peer]"
      echo "# $peer ${H_ADDR[$j]} — ${H_NOTE[$j]}"
      echo "PublicKey = $ppub"
      echo "AllowedIPs = ${H_ADDR[$j]}/32"
      if [[ "${H_PUBIP[$j]}" != "-" ]]; then
        echo "Endpoint = ${H_PUBIP[$j]}:${H_PORT[$j]}"
        # Host di belakang NAT harus mendial dan menjaga lubang NAT tetap terbuka.
        if [[ "${H_PUBIP[$i]}" == "-" ]]; then
          echo "PersistentKeepalive = 25"
        fi
      else
        echo "# tanpa Endpoint: $peer harus mendial lebih dulu (di belakang NAT)"
      fi
      echo ""
    done
  } > "$3"
}

link_rules() {
  # $1 = nama array asosiatif, $2 = host, $3 = proto
  local -n map="$1"
  local host="$2" proto="$3"
  local addr ports note
  [[ -n "${map[$host]:-}" ]] || return 0
  while IFS=: read -r addr ports note; do
    [[ -n "$addr" ]] || continue
    [[ -n "$note" ]] || note="mesh"
    printf '    ip saddr %s %s dport { %s } accept   # %s\n' \
      "$addr" "$proto" "${ports//,/, }" "$note"
  done <<< "${map[$host]}"
}

emit_nft() {
  local name="$1" i="$2" file="$3"
  local wg_srcs="" nat_peers="" j

  for j in "${!H_NAME[@]}"; do
    (( j == i )) && continue
    if [[ "${H_PUBIP[$j]}" == "-" ]]; then
      nat_peers+="${nat_peers:+, }${H_NAME[$j]}"
    else
      wg_srcs+="${wg_srcs:+, }${H_PUBIP[$j]}"
    fi
  done

  {
    echo "#!/usr/sbin/nft -f"
    echo "# NYX firewall — host \`$name\` (${H_ADDR[$i]})"
    echo "# ${H_NOTE[$i]}"
    echo "# Dibangkitkan scripts/mesh/gen.sh dari scripts/mesh/{hosts,links}.tsv."
    echo "# Doktrin: docs/10 §10.1.1 — default deny, hanya port publik §10.1 yang terbuka."
    echo "#"
    echo "# Pasang:  nft -c -f nyx.nft   (uji)   lalu   nft -f nyx.nft"
    echo "# Hati-hati: aturan ini men-drop semua yang tidak tercantum, termasuk SSH"
    echo "# dari jaringan yang tidak ada di hosts.tsv. Pastikan sesi SSH Anda lolos"
    echo "# sebelum melepas aturan lama."
    echo ""
    echo "table inet nyx"
    echo "delete table inet nyx"
    echo ""
    echo "table inet nyx {"
    echo "  chain input {"
    echo "    type filter hook input priority 0; policy drop;"
    echo "    ct state established,related accept"
    echo "    ct state invalid drop"
    echo "    iif lo accept"
    echo "    ip protocol icmp accept"
    echo "    ip6 nexthdr ipv6-icmp accept"
    echo ""
    echo "    # WireGuard: handshake tetap diautentikasi kuncinya."
    if [[ -n "$nat_peers" ]]; then
      echo "    # PERINGATAN: $nat_peers di belakang NAT — handshake masuk mereka berasal"
      echo "    # dari IP keluar NAT (tidak ada di hosts.tsv) dan akan DITOLAK aturan di bawah."
      echo "    # Tambahkan alamat keluar itu bila peer NAT harus bisa mendial host ini."
    fi
    if [[ -n "$wg_srcs" ]]; then
      echo "    ip saddr { $wg_srcs } udp dport ${H_PORT[$i]} accept"
    else
      echo "    # Tidak ada peer dengan IP publik statis: batasi saddr tidak mungkin."
      echo "    udp dport ${H_PORT[$i]} accept"
    fi
    echo ""
    if [[ "${H_TCP[$i]}" != "-" ]]; then
      echo "    # Port publik TCP §10.1."
      echo "    tcp dport { ${H_TCP[$i]//,/, } } accept"
    fi
    if [[ "${H_UDP[$i]}" != "-" ]]; then
      echo "    # Port publik UDP §10.1."
      echo "    udp dport { ${H_UDP[$i]//,/, } } accept"
    fi
    echo ""
    echo "    # Link mesh (scripts/mesh/links.tsv): hanya host sumber yang tercantum."
    link_rules LINKS_TCP "$name" tcp
    link_rules LINKS_UDP "$name" udp
    echo "  }"
    echo ""
    echo "  chain forward {"
    echo "    type filter hook forward priority 0; policy drop;"
    echo "  }"
    echo ""
    echo "  chain output {"
    echo "    type filter hook output priority 0; policy accept;"
    echo "  }"
    echo "}"
  } > "$file"
}

# --- tulis -------------------------------------------------------------------
mkdir -p "$OUT"
green=0
for i in "${!H_NAME[@]}"; do
  name="${H_NAME[$i]}"
  [[ -n "$ONLY_HOST" && "$name" != "$ONLY_HOST" ]] && continue
  dir="$OUT/$name"
  mkdir -p "$dir"

  wg="$dir/wg0.conf"
  : > "$wg"
  emit_wg "$name" "$i" "$wg"

  nft="$dir/nyx.nft"
  emit_nft "$name" "$i" "$nft"
  chmod 644 "$nft"

  if [[ "$GEN_KEYS" == "1" ]]; then chmod 600 "$wg"; else chmod 644 "$wg"; fi
  green=$((green + 1))
done

# Peringatan jujur: host tanpa IP publik hanya bisa mendial.
nat_hosts=()
for i in "${!H_NAME[@]}"; do
  [[ "${H_PUBIP[$i]}" == "-" ]] && nat_hosts+=("${H_NAME[$i]}")
done
if (( ${#nat_hosts[@]} > 0 )); then
  for h in "${nat_hosts[@]}"; do
    echo "⚠️  $h di belakang NAT: host lain tidak bisa mendialnya."
    # Link yang tujuannya host NAT = koneksi masuk yang tidak akan pernah sampai.
    while IFS=$'\t' read -r src dst _; do
      [[ -z "${src// /}" || "$src" == \#* || "${dst:-}" != "$h" ]] && continue
      echo "   link $src -> $dst TIDAK akan terbentuk: balik arahnya atau beri $h IP publik."
    done < "$LINKS_FILE"
  done
fi
if (( ${#nat_hosts[@]} == ${#H_NAME[@]} )); then
  die "tidak ada host dengan IP publik: mesh tidak akan pernah terbentuk"
fi

echo ""
echo "✅ $green host ditulis ke $OUT"
if [[ "$GEN_KEYS" == "1" ]]; then
  echo "   Kunci publik: $PUBKEYS_FILE"
  echo "   Kunci privat: $KEYS_DIR/<host>.key (0600) — bagikan per host lewat kanal aman."
else
  echo "   Config memakai placeholder kunci; jalankan ulang dengan --keys untuk kunci nyata."
fi
echo ""
echo "Langkah berikutnya (per host, manual):"
echo "  install -m 600 wg0.conf /etc/wireguard/wg0.conf"
echo "  systemctl enable --now wg-quick@wg0"
echo "  nft -c -f nyx.nft && nft -f nyx.nft   # uji dulu sebelum melepas aturan lama"
echo "  wg show    # pastikan semua peer handshake"
