# [B2] Simulasi ingress dua host (`core` + `core-b`).
#
# Produksi memakai nginx/Cloudflare dengan sticky session berdasarkan IP atau
# cookie milik LB. Di sim, `$remote_addr` untuk semua request dari host Docker
# adalah gateway yang sama, jadi IP-hash saja akan menumpuk ke satu backend.
# Karena itu pilihan awal memakai split deterministik dari IP + User-Agent,
# lalu disimpan di cookie `nyx_sim_backend` supaya request berikutnya sticky.
#
# Nilai `$nyx_api_target` adalah alamat Docker (di-resolve ulang oleh resolver
# 127.0.0.11), bukan nama upstream statis — perilaku recreate container tetap
# sama seperti sebelumnya.
split_clients "${remote_addr}${http_user_agent}" $nyx_api_initial {
    50% "server:4000";
    *   "server-b:4000";
}

map $cookie_nyx_sim_backend $nyx_api_target {
    default $nyx_api_initial;
    "a"     "server:4000";
    "b"     "server-b:4000";
}

map $nyx_api_target $nyx_api_cookie {
    "server:4000" "a";
    default       "b";
}
