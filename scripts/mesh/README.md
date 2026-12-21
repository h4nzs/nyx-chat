# `scripts/mesh` — pembangkit config WireGuard + nftables

The multi-host production topology (`docs/10` §10.1.1) connects seven hosts via
WireGuard `10.44.0.0/24` with default firewall-deny. Script here
translate **two data files** into config per host:

| File | Contents |
|---|---|
| `hosts.tsv` | host list: WG address, public IP (or `-` = behind NAT), `ListenPort`, TCP/UDP public port, description |
| `links.tsv` | who can contact whom on `wg0`, along with the port (matrix `docs/10` §10.1.1) |
| `gen.sh` | generator; the output is `build/mesh/<host>/{wg0.conf,nyx.nft}` |

`build/` is gitignored, so the generated config never enters the repo — and
so does the private key.

## Pakai

```bash
bash scripts/mesh/gen.sh                  # key placeholder, to build/mesh/
bash scripts/mesh/gen.sh --keys           # real private key (need `wg`)
bash scripts/mesh/gen.sh --host edge      # one host only (distribution per host)
bash scripts/mesh/gen.sh --out /tmp/mesh  # another directory
```

Each `wg0.conf` contains that host's `[Interface]` and one `[Peer]` for each
another host with `AllowedIPs = <address>/32`. `nyx.nft` is table `inet nyx`
complete (input policy `drop`, established, loopback, ICMP, WG handshake
restricted `ip saddr`, public port from `hosts.tsv`, then link rules from
`links.tsv`).

## Key

Without `--keys`, all keys are placeholders (`REPLACE_WITH_…`) on purpose
can't be used — mis-stitching is immediately visible. With `--keys`, script
calling `wg genkey`/`wg pubkey`, saving `build/mesh/keys/<host>.key` (0600),
and write `build/mesh/pubkeys.txt`. Share **only** `pubkeys.txt`; key
private is transferred to the respective host via a secure channel (eg. `ssh` +
`install -m 600`). The script does not distribute keys and does not store anything
in git.

Existing keys are not overwritten: `--keys` reuses them
`keys/<host>.key`, so rerunning after changing `links.tsv` is safe.
Deleting that file = creating a new WG identity for that host (all peers
must be resurrected).

## Install (manual, per host)

```bash
install -m 600 wg0.conf /etc/wireguard/wg0.conf
systemctl enable --now wg-quick@wg0
wg show                                # all peers must handshake

nft -c -f nyx.nft                      # test syntax + content
nft -f nyx.nft                         # install (replace nyx inet table)
```

`nyx.nft` uses the idiom `table inet nyx` + `delete table inet nyx` so
safe to run repeatedly (tested), but it **doesn't** delete other tables
and don't touch `nftables.service`/`iptables`. Rule `policy drop` on
`input` applies to everything not listed — make sure your SSH session passes
before installing it on a remote host, and consider `nft -f` via `at`/
timer with rollback.

## Honest boundaries

- **Host behind NAT** (`public_ip = -`) can only dial. Script
  warns the link whose destination is a NAT host, and the same warning appears
  as a comment on the opposing host's `nyx.nft`. Mesh with more than one NAT host
  requires relay/intermediate endpoint — not supported here.
- **No sysctl, NAT, or routing.** For pure `/32` mesh there is no need
  `ip_forward`; if there is a subnet behind the host, that's manual work.
- **Not installing anything.** `deploy.yml` does not touch WireGuard/nftables
  (`docs/10` §10.1) — remains owner ops.
- **The public port in `hosts.tsv` is a TEST-NET-3** (RFC 5737) placeholder. Contents
  Real IP before use; the script does not validate that the IP is yours.
- **`--keys` needs `wireguard-tools`.** That path is not yet executed in this repo
  (dev machine doesn't have `wg`); keyless path and nft validation already tested.

## Verify

```bash
shellcheck scripts/mesh/gen.sh
bash scripts/mesh/gen.sh --out /tmp/mesh
unshare -rn sh -c 'nft -c -f /tmp/mesh/core/nyx.nft'   # needs CAP_NET_ADMIN
```

`nft -c` requires root/CAP_NET_ADMIN privileges; `unshare -rn` gives the network namespace
itself without touching the host's firewall.
