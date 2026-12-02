# [deploy/sim] Lokasi API yang dipakai baik oleh profil same-origin maupun
# split-origin. Variabel `$nyx_api`, `$nyx_relay`, dan `$nyx_ohttp_relay` WAJIB
# di-set di blok `server` yang meng-include file ini (nginx tidak mewarisi `set`
# antar file).

location = /api/ohttp/relay {
    rewrite ^/api/ohttp/relay$ /relay break;
    proxy_pass http://$nyx_ohttp_relay;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_read_timeout 30s;
}

# [docs/42 §42.7] Dua share PIR memakai dua relay berbeda.
location = /api/ohttp/relay-a {
    rewrite ^/api/ohttp/relay-a$ /relay break;
    proxy_pass http://$nyx_ohttp_relay_a;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_read_timeout 30s;
}

location = /api/ohttp/relay-b {
    rewrite ^/api/ohttp/relay-b$ /relay break;
    proxy_pass http://$nyx_ohttp_relay_b;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_read_timeout 30s;
}

location /api/ {
    proxy_pass http://$nyx_api;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
}

location /socket.io/ {
    # [docs/10 §10.10.0] Fallback WSS = proses `relay` terpisah di core.
    proxy_pass http://$nyx_relay;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}

location /uploads/ {
    proxy_pass http://$nyx_api;
    proxy_set_header Host $host;
}

location = /health {
    proxy_pass http://$nyx_api/health;
    proxy_set_header Host $host;
}
