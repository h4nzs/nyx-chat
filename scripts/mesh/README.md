# `scripts/mesh` — pembangkit config WireGuard + nftables

Topologi produksi multi-host (`docs/43` §43.6.4) menghubungkan lima host lewat
WireGuard `10.44.0.0/24` dengan firewall default-deny. Skrip di sini
menerjemahkan **dua berkas data** menjadi config per host:

| Berkas | Isi |
|---|---|
| `hosts.tsv` | daftar host: alamat WG, IP publik (atau `-` = di belakang NAT), `ListenPort`, port publik TCP/UDP, keterangan |
| `links.tsv` | siapa boleh menghubungi siapa di atas `wg0`, beserta portnya (matriks `docs/10` §10.1.1) |
| `gen.sh` | pembangkit; keluarannya `build/mesh/<host>/{wg0.conf,nyx.nft}` |

`build/` gitignored, jadi config hasil generate tidak pernah masuk repo — dan
begitu juga kunci privat.

## Pakai

```bash
bash scripts/mesh/gen.sh                  # placeholder kunci, ke build/mesh/
bash scripts/mesh/gen.sh --keys           # kunci privat nyata (butuh `wg`)
bash scripts/mesh/gen.sh --host edge      # satu host saja (distribusi per host)
bash scripts/mesh/gen.sh --out /tmp/mesh  # direktori lain
```

Setiap `wg0.conf` berisi `[Interface]` host itu dan satu `[Peer]` untuk setiap
host lain dengan `AllowedIPs = <alamat>/32`. `nyx.nft` adalah tabel `inet nyx`
lengkap (input policy `drop`, established, loopback, ICMP, handshake WG yang
dibatasi `ip saddr`, port publik dari `hosts.tsv`, lalu aturan link dari
`links.tsv`).

## Kunci

Tanpa `--keys`, semua kunci adalah placeholder (`REPLACE_WITH_…`) yang sengaja
tidak bisa dipakai — salah tempel langsung terlihat. Dengan `--keys`, skrip
memanggil `wg genkey`/`wg pubkey`, menyimpan `build/mesh/keys/<host>.key` (0600),
dan menulis `build/mesh/pubkeys.txt`. Bagikan **hanya** `pubkeys.txt`; kunci
privat dipindahkan ke host masing-masing lewat kanal aman (mis. `ssh` +
`install -m 600`). Skrip tidak mendistribusikan kunci dan tidak menyimpan apa pun
di git.

Kunci yang sudah ada tidak ditimpa: `--keys` memakai ulang
`keys/<host>.key`, jadi menjalankan ulang setelah mengubah `links.tsv` aman.
Menghapus berkas itu = membuat identitas WG baru untuk host tersebut (semua peer
harus dibangkitkan ulang).

## Pasang (manual, per host)

```bash
install -m 600 wg0.conf /etc/wireguard/wg0.conf
systemctl enable --now wg-quick@wg0
wg show                                # semua peer harus handshake

nft -c -f nyx.nft                      # uji sintaks + isi
nft -f nyx.nft                         # pasang (mengganti tabel inet nyx)
```

`nyx.nft` memakai idiom `table inet nyx` + `delete table inet nyx` sehingga
aman dijalankan berulang (sudah diuji), tetapi ia **tidak** menghapus tabel lain
dan tidak menyentuh `nftables.service`/`iptables`. Aturan `policy drop` pada
`input` berlaku untuk semua yang tidak tercantum — pastikan sesi SSH Anda lolos
sebelum memasangnya di host remote, dan pertimbangkan `nft -f` lewat `at`/
timer dengan rollback.

## Batasan yang jujur

- **Host di belakang NAT** (`public_ip = -`) hanya bisa mendial. Skrip
  memperingatkan link yang tujuannya host NAT, dan peringatan yang sama muncul
  sebagai komentar di `nyx.nft` host lawan. Mesh dengan lebih dari satu host NAT
  butuh relay/endpoint perantara — tidak didukung di sini.
- **Tidak ada sysctl, NAT, atau routing.** Untuk mesh `/32` murni tidak perlu
  `ip_forward`; kalau kelak ada subnet di belakang host, itu pekerjaan manual.
- **Tidak memasang apa pun.** `deploy.yml` tidak menyentuh WireGuard/nftables
  (`docs/10` §10.1) — tetap owner ops.
- **Port publik di `hosts.tsv` adalah placeholder TEST-NET-3** (RFC 5737). Isi
  IP nyata sebelum dipakai; skrip tidak memvalidasi bahwa IP itu milik Anda.
- **`--keys` butuh `wireguard-tools`.** Jalur itu belum dijalankan di repo ini
  (mesin dev tidak punya `wg`); jalur tanpa kunci dan validasi nft sudah diuji.

## Verifikasi

```bash
shellcheck scripts/mesh/gen.sh
bash scripts/mesh/gen.sh --out /tmp/mesh
unshare -rn sh -c 'nft -c -f /tmp/mesh/core/nyx.nft'   # butuh CAP_NET_ADMIN
```

`nft -c` butuh hak root/CAP_NET_ADMIN; `unshare -rn` memberi namespace jaringan
sendiri tanpa menyentuh firewall host.
